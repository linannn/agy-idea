import http from 'node:http';
import https from 'node:https';
import { getCandidateStreamUrls, validateStreamUrl } from './discovery.mjs';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_PROBE_TIMEOUT_MS = 280;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;

export class McpHttpStatusError extends Error {
  constructor(statusCode, bodyText, url) {
    super(`HTTP ${statusCode} from ${url}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`);
    this.name = 'McpHttpStatusError';
    this.statusCode = statusCode;
    this.bodyText = bodyText;
    this.url = url;
  }
}

export class McpRpcError extends Error {
  constructor(rpcError) {
    super(rpcError?.message || 'MCP JSON-RPC error');
    this.name = 'McpRpcError';
    this.code = rpcError?.code;
    this.data = rpcError?.data;
  }
}

function parseSseMessages(chunkBuffer, onJsonMessage) {
  let buf = chunkBuffer.replace(/\r\n/g, '\n');
  let sepIdx;
  while ((sepIdx = buf.indexOf('\n\n')) !== -1) {
    const rawEvent = buf.slice(0, sepIdx);
    buf = buf.slice(sepIdx + 2);
    const dataLines = [];
    for (const line of rawEvent.split('\n')) {
      if (line.startsWith('data:')) {
        const val = line.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }
    if (dataLines.length > 0) {
      const payloadText = dataLines.join('\n').trim();
      if (payloadText) {
        try {
          onJsonMessage(JSON.parse(payloadText));
        } catch {
          // Ignore malformed non-JSON event frames
        }
      }
    }
  }
  return buf;
}

export class StreamableHttpClient {
  constructor(endpointUrl, options = {}) {
    this.parsedUrl = validateStreamUrl(endpointUrl, {
      env: options.env || process.env,
      allowRemote: Boolean(options.allowRemote),
    });
    this.endpointUrl = this.parsedUrl.href;
    this.clientName = options.clientName || 'agy-idea';
    this.clientVersion = options.clientVersion || '1.0.0';
    this.sessionId = null;
    this.protocolVersion = DEFAULT_PROTOCOL_VERSION;
    this.serverInfo = null;
    this.serverCapabilities = null;
    this.initialized = false;
    this._nextId = 1;
    this._sessionEpoch = 0;
    this._closeEpoch = 0;
    this._connectingPromise = null;
  }

  async connect(timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
    if (this.initialized) return this.serverInfo;
    if (this._connectingPromise) return this._connectingPromise;

    const connectEpoch = this._closeEpoch;
    this._connectingPromise = (async () => {
      try {
        const initRes = await this._sendRpcRequest(
          'initialize',
          {
            protocolVersion: DEFAULT_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: {
              name: this.clientName,
              version: this.clientVersion,
            },
          },
          timeoutMs,
          { allowSessionRetry: false },
        );
        if (this._closeEpoch !== connectEpoch) {
          await this._sendDeleteSession(this.sessionId);
          this.sessionId = null;
          this.initialized = false;
          throw new Error('IDEA MCP client closed during connect');
        }
        if (typeof initRes?.protocolVersion === 'string' && initRes.protocolVersion.trim()) {
          this.protocolVersion = initRes.protocolVersion.trim();
        }
        this.serverInfo = initRes?.serverInfo || {};
        this.serverCapabilities = initRes?.capabilities || {};

        // Fire notifications/initialized per MCP spec before marking initialized so concurrent callers await _connectingPromise
        await this._sendNotification('notifications/initialized', {}, Math.max(timeoutMs, 500));
        if (this._closeEpoch !== connectEpoch) {
          await this._sendDeleteSession(this.sessionId);
          this.sessionId = null;
          this.initialized = false;
          throw new Error('IDEA MCP client closed during connect');
        }
        this._sessionEpoch++;
        this.initialized = true;
        return this.serverInfo;
      } catch (err) {
        this.initialized = false;
        this.sessionId = null;
        throw err;
      } finally {
        this._connectingPromise = null;
      }
    })();

    return this._connectingPromise;
  }

  async listTools(timeoutMs = 5_000) {
    await this.connect();
    const res = await this._sendRpcRequest('tools/list', {}, timeoutMs);
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name, args = {}, timeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
    await this.connect();
    return this._sendRpcRequest(
      'tools/call',
      { name, arguments: args },
      timeoutMs,
    );
  }

  async _sendDeleteSession(sid) {
    if (!sid) return;
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const transport = this.parsedUrl.protocol === 'https:' ? https : http;
      const req = transport.request(
        this.parsedUrl,
        {
          method: 'DELETE',
          agent: false,
          headers: {
            'mcp-session-id': sid,
          },
        },
        (res) => {
          res.resume();
          res.on('end', finish);
          res.on('close', finish);
          res.on('error', finish);
        },
      );
      req.setTimeout(200, () => {
        req.destroy();
        finish();
      });
      req.on('error', finish);
      req.end();
    });
  }

  async close() {
    this._closeEpoch++;
    const sid = this.sessionId;
    this.initialized = false;
    this.sessionId = null;
    await this._sendDeleteSession(sid);
  }

  async _sendNotification(method, params = {}, timeoutMs = 1_000) {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      method,
      ...(params && Object.keys(params).length > 0 ? { params } : {}),
    });
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': Buffer.byteLength(body),
    };
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }
    if (this.protocolVersion) {
      headers['mcp-protocol-version'] = this.protocolVersion;
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const transport = this.parsedUrl.protocol === 'https:' ? https : http;
      const req = transport.request(
        this.parsedUrl,
        {
          method: 'POST',
          agent: false,
          headers,
        },
        (res) => {
          const statusCode = res.statusCode || 500;
          if (statusCode >= 200 && statusCode < 300) {
            const newSid = res.headers['mcp-session-id'];
            if (typeof newSid === 'string' && newSid.trim()) {
              this.sessionId = newSid.trim();
            }
            res.resume();
            res.on('end', finishResolve);
            res.on('close', finishResolve);
            res.on('error', finishReject);
          } else {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              finishReject(new McpHttpStatusError(statusCode, Buffer.concat(chunks).toString('utf-8'), this.endpointUrl));
            });
            res.on('close', () => {
              if (!settled) {
                finishReject(new McpHttpStatusError(statusCode, Buffer.concat(chunks).toString('utf-8'), this.endpointUrl));
              }
            });
            res.on('error', finishReject);
          }
        },
      );
      const timer = setTimeout(() => {
        req.destroy(new Error(`Notification ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      req.on('error', finishReject);
      req.end(body);
    });
  }

  async _sendRpcRequest(method, params = {}, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, { allowSessionRetry = true } = {}) {
    const usedEpoch = this._sessionEpoch;
    const usedSessionId = this.sessionId;
    try {
      return await this._sendRpcRequestOnce(method, params, timeoutMs);
    } catch (err) {
      // Per MCP Streamable HTTP spec, HTTP 404 (or 400 invalid session) indicates expired session on IDE restart.
      // Guard reset so concurrent 404s coalesce onto one reconnect instead of clobbering a freshly recovered session.
      if (
        allowSessionRetry
        && err instanceof McpHttpStatusError
        && (err.statusCode === 404 || (err.statusCode === 400 && /session/i.test(err.bodyText)))
      ) {
        if (!this._connectingPromise && this._sessionEpoch === usedEpoch && this.sessionId === usedSessionId) {
          this.initialized = false;
          this.sessionId = null;
        }
        await this.connect(Math.min(Math.max(timeoutMs, 1_500), 3_000));
        return this._sendRpcRequestOnce(method, params, timeoutMs);
      }
      throw err;
    }
  }

  async _sendRpcRequestOnce(method, params, timeoutMs) {
    const reqId = this._nextId++;
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: reqId,
      method,
      params: params ?? {},
    });

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': Buffer.byteLength(body),
    };
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }
    if (this.initialized && this.protocolVersion) {
      headers['mcp-protocol-version'] = this.protocolVersion;
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const transport = this.parsedUrl.protocol === 'https:' ? https : http;
      const req = transport.request(
        this.parsedUrl,
        {
          method: 'POST',
          agent: false,
          headers,
        },
        (res) => {
          const statusCode = res.statusCode || 500;
          const contentType = String(res.headers['content-type'] || '').toLowerCase();

          if (statusCode < 200 || statusCode >= 300) {
            const errChunks = [];
            res.on('data', (c) => errChunks.push(c));
            res.on('end', () => {
              finishReject(new McpHttpStatusError(statusCode, Buffer.concat(errChunks).toString('utf-8'), this.endpointUrl));
            });
            res.on('close', () => {
              if (!settled) {
                finishReject(new McpHttpStatusError(statusCode, Buffer.concat(errChunks).toString('utf-8'), this.endpointUrl));
              }
            });
            res.on('error', finishReject);
            return;
          }

          const newSid = res.headers['mcp-session-id'];
          if (typeof newSid === 'string' && newSid.trim()) {
            this.sessionId = newSid.trim();
          }

          const handleRpcMessage = (msg) => {
            if (!msg || typeof msg !== 'object') return;
            if (Array.isArray(msg)) {
              for (const item of msg) handleRpcMessage(item);
              return;
            }
            // If server sends a reverse request (e.g., ping or roots/list) during SSE stream, reply politely
            if (msg.method && msg.id !== undefined && msg.result === undefined && msg.error === undefined) {
              this._replyServerRequest(msg);
              return;
            }
            if (msg.id === reqId) {
              if (msg.error) {
                finishReject(new McpRpcError(msg.error));
              } else {
                finishResolve(msg.result);
              }
              res.destroy();
            }
          };

          if (contentType.includes('text/event-stream')) {
            res.setEncoding('utf-8');
            let sseBuf = '';
            res.on('data', (chunk) => {
              sseBuf = parseSseMessages(sseBuf + chunk, handleRpcMessage);
            });
            res.on('end', () => {
              if (!settled && sseBuf.trim()) {
                parseSseMessages(`${sseBuf}\n\n`, handleRpcMessage);
              }
              if (!settled) {
                finishReject(new Error(`SSE stream closed before receiving response for ${method} (id=${reqId})`));
              }
            });
            res.on('close', () => {
              if (!settled) {
                finishReject(new Error(`socket hang up: SSE stream terminated prematurely for ${method} (id=${reqId})`));
              }
            });
            res.on('error', (err) => {
              if (!settled) finishReject(err);
            });
          } else {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const rawText = Buffer.concat(chunks).toString('utf-8').trim();
              if (!rawText) {
                finishReject(new Error(`Empty HTTP ${statusCode} response from ${this.endpointUrl} for ${method} (id=${reqId})`));
                return;
              }
              try {
                handleRpcMessage(JSON.parse(rawText));
                if (!settled) {
                  finishReject(new Error(`JSON response did not contain matching id=${reqId} for ${method}`));
                }
              } catch (parseErr) {
                finishReject(new Error(`Invalid JSON response from ${this.endpointUrl}: ${parseErr.message}`));
              }
            });
            res.on('close', () => {
              if (!settled) {
                finishReject(new Error(`socket hang up: HTTP response terminated prematurely for ${method} (id=${reqId})`));
              }
            });
            res.on('error', finishReject);
          }
        },
      );

      const timer = setTimeout(() => {
        req.destroy(new Error(`MCP request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      req.on('error', finishReject);
      req.end(body);
    });
  }

  _replyServerRequest(serverMsg) {
    let result = {};
    if (serverMsg.method === 'roots/list') {
      result = { roots: [] };
    }
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: serverMsg.id,
      result,
    });
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': Buffer.byteLength(body),
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    const transport = this.parsedUrl.protocol === 'https:' ? https : http;
    const req = transport.request(
      this.parsedUrl,
      {
        method: 'POST',
        agent: false,
        headers,
      },
      (res) => res.resume(),
    );
    req.setTimeout(1_000, () => req.destroy());
    req.on('error', () => {});
    req.end(body);
  }
}

function scoreServerInfo(serverInfo) {
  const name = String(serverInfo?.name || '').toLowerCase();
  if (name.includes('intellij') || name.includes('idea')) return 3;
  if (name.includes('jetbrains')) return 2;
  return 1;
}

/**
 * Probes candidate IDEA MCP `/stream` URLs concurrently and returns a connected StreamableHttpClient,
 * or `null` if no IDEA MCP server is reachable within `probeTimeoutMs`.
 */
export async function discoverAndConnectIdeaClient({
  env = process.env,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  clientName = 'agy-idea',
} = {}) {
  const urls = getCandidateStreamUrls(env);
  if (urls.length === 0) return null;

  const attempts = await Promise.all(
    urls.map(async (url, index) => {
      try {
        const client = new StreamableHttpClient(url, { clientName, env });
        const serverInfo = await client.connect(probeTimeoutMs);
        return { ok: true, client, serverInfo, index, score: scoreServerInfo(serverInfo) };
      } catch {
        return { ok: false, client: null, index, score: 0 };
      }
    }),
  );

  const winners = attempts
    .filter((a) => a.ok)
    .sort((a, b) => (b.score - a.score) || (a.index - b.index));

  if (winners.length === 0) return null;

  // Cleanly close any secondary sessions if multiple JetBrains IDEs responded
  for (let i = 1; i < winners.length; i++) {
    winners[i].client.close().catch(() => {});
  }
  return winners[0].client;
}
