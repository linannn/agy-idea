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
    this.clientVersion = options.clientVersion || '1.1.1';
    this.sessionId = null;
    this.protocolVersion = DEFAULT_PROTOCOL_VERSION;
    this.serverInfo = null;
    this.serverCapabilities = null;
    this.initialized = false;
    this._nextId = 1;
    this._sessionEpoch = 0;
    this._closeEpoch = 0;
    this._closed = false;
    this._retired = false;
    this._connectingPromise = null;
    this._activeRequests = new Set();
  }

  _assertUsable(allowRetiredInFlight = false) {
    if (this._closed || (!allowRetiredInFlight && this._retired)) {
      throw new Error('IDEA MCP client closed');
    }
  }

  _releaseActiveRequest(req) {
    if (req) this._activeRequests.delete(req);
    if (this._retired && !this._closed && this._activeRequests.size === 0) {
      this.close().catch(() => {});
    }
  }

  retire() {
    if (this._closed || this._retired) return;
    this._retired = true;
    this._closeEpoch++;
    if (this._activeRequests.size === 0) {
      this.close().catch(() => {});
    }
  }

  async connect(timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
    this._assertUsable();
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
        if (this._closed || this._retired || this._closeEpoch !== connectEpoch) {
          const orphanSid = this.sessionId;
          this.sessionId = null;
          this.initialized = false;
          await this._sendDeleteSession(orphanSid);
          throw new Error('IDEA MCP client closed');
        }
        if (typeof initRes?.protocolVersion === 'string' && initRes.protocolVersion.trim()) {
          this.protocolVersion = initRes.protocolVersion.trim();
        }
        this.serverInfo = initRes?.serverInfo || {};
        this.serverCapabilities = initRes?.capabilities || {};

        // Fire notifications/initialized per MCP spec before marking initialized so concurrent callers await _connectingPromise
        await this._sendNotification('notifications/initialized', {}, Math.max(timeoutMs, 500));
        if (this._closed || this._retired || this._closeEpoch !== connectEpoch) {
          const orphanSid = this.sessionId;
          this.sessionId = null;
          this.initialized = false;
          await this._sendDeleteSession(orphanSid);
          throw new Error('IDEA MCP client closed');
        }
        this._sessionEpoch++;
        this.initialized = true;
        return this.serverInfo;
      } catch (err) {
        const failedSid = this.sessionId;
        this._sessionEpoch++;
        this.initialized = false;
        this.sessionId = null;
        if (failedSid) {
          await this._sendDeleteSession(failedSid).catch(() => {});
        }
        throw err;
      } finally {
        this._connectingPromise = null;
      }
    })();

    return this._connectingPromise;
  }

  async listTools(timeoutMs = 5_000) {
    this._assertUsable();
    await this.connect();
    this._assertUsable();
    const res = await this._sendRpcRequest('tools/list', {}, timeoutMs);
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name, args = {}, timeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
    this._assertUsable();
    await this.connect();
    this._assertUsable();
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
    this._closed = true;
    this._retired = true;
    this._closeEpoch++;
    const sid = this.sessionId;
    this.initialized = false;
    this.sessionId = null;
    for (const activeReq of [...this._activeRequests]) {
      try {
        activeReq.destroy(new Error('IDEA MCP client closed'));
      } catch {
        // ignore destroy failure
      }
    }
    this._activeRequests.clear();
    await this._sendDeleteSession(sid);
  }

  async _sendNotification(method, params = {}, timeoutMs = 1_000) {
    this._assertUsable();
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

    const reqCloseEpoch = this._closeEpoch;
    const reqSessionEpoch = this._sessionEpoch;
    await new Promise((resolve, reject) => {
      let settled = false;
      let req;
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._releaseActiveRequest(req);
        resolve();
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._releaseActiveRequest(req);
        reject(err);
      };

      const transport = this.parsedUrl.protocol === 'https:' ? https : http;
      req = transport.request(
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
            if (
              this._closeEpoch === reqCloseEpoch
              && this._sessionEpoch === reqSessionEpoch
              && typeof newSid === 'string'
              && newSid.trim()
            ) {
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
      this._activeRequests.add(req);
      const timer = setTimeout(() => {
        req.destroy(new Error(`Notification ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      req.on('error', finishReject);
      req.end(body);
    });
  }

  async _sendRpcRequest(method, params = {}, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, { allowSessionRetry = true } = {}) {
    this._assertUsable();
    const startMs = Date.now();
    const usedCloseEpoch = this._closeEpoch;
    const usedEpoch = this._sessionEpoch;
    const usedSessionId = this.sessionId;
    try {
      return await this._sendRpcRequestOnce(method, params, timeoutMs);
    } catch (err) {
      // Per MCP Streamable HTTP spec, HTTP 404 (or 400 invalid session) indicates expired session on IDE restart.
      // Guard with _closed/_retired/_closeEpoch and _sessionEpoch so closed/retired clients never resurrect.
      if (
        allowSessionRetry
        && !this._closed
        && !this._retired
        && this._closeEpoch === usedCloseEpoch
        && err instanceof McpHttpStatusError
        && (err.statusCode === 404 || (err.statusCode === 400 && /session/i.test(err.bodyText)))
      ) {
        const remainingBeforeConnect = timeoutMs - (Date.now() - startMs);
        if (remainingBeforeConnect < 350) {
          throw err;
        }
        if (!this._connectingPromise && this._sessionEpoch === usedEpoch && this.sessionId === usedSessionId) {
          this._sessionEpoch++;
          this.initialized = false;
          this.sessionId = null;
        }
        const reconnectTimeout = Math.min(remainingBeforeConnect, 3_000);
        await this.connect(reconnectTimeout);
        if (this._closed || this._retired || this._closeEpoch !== usedCloseEpoch) {
          throw err;
        }
        const remainingAfterConnect = timeoutMs - (Date.now() - startMs);
        if (remainingAfterConnect < 200) {
          throw err;
        }
        return this._sendRpcRequestOnce(method, params, remainingAfterConnect);
      }
      throw err;
    }
  }

  async _sendRpcRequestOnce(method, params, timeoutMs) {
    this._assertUsable();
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

    const reqCloseEpoch = this._closeEpoch;
    const reqSessionEpoch = this._sessionEpoch;
    return new Promise((resolve, reject) => {
      let settled = false;
      let req;
      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._releaseActiveRequest(req);
        resolve(val);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._releaseActiveRequest(req);
        reject(err);
      };

      const transport = this.parsedUrl.protocol === 'https:' ? https : http;
      req = transport.request(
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
          if (
            this._closeEpoch === reqCloseEpoch
            && this._sessionEpoch === reqSessionEpoch
            && typeof newSid === 'string'
            && newSid.trim()
          ) {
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
                const sseErr = new Error(`SSE stream closed before receiving response for ${method} (id=${reqId})`);
                sseErr.code = 'ERR_SSE_PREMATURE_CLOSE';
                finishReject(sseErr);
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

      this._activeRequests.add(req);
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
 * Probes candidate IDEA MCP `/stream` URLs concurrently with priority early-return:
 * returns immediately as soon as the highest-priority IntelliJ IDEA candidate (score 3) connects
 * and all higher-priority indices have settled, aborting remaining slow probes cleanly.
 */
export async function discoverAndConnectIdeaClient({
  env = process.env,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  clientName = 'agy-idea',
} = {}) {
  const urls = getCandidateStreamUrls(env);
  if (urls.length === 0) return null;

  return new Promise((resolve) => {
    const results = new Array(urls.length).fill(null);
    const clients = new Array(urls.length).fill(null);
    let remaining = urls.length;
    let settled = false;

    const finishWithWinner = (winnerIndex) => {
      if (settled) return;
      settled = true;
      for (let i = 0; i < clients.length; i++) {
        if (i !== winnerIndex && clients[i]) {
          clients[i].close().catch(() => {});
        }
      }
      resolve(winnerIndex >= 0 ? clients[winnerIndex] : null);
    };

    const trySettle = () => {
      if (settled) return;
      // Early return when highest-priority prefix has settled and an optimal score=3 IntelliJ IDEA won
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (r === null) break;
        if (r.ok && r.score === 3) {
          finishWithWinner(i);
          return;
        }
      }
      if (remaining > 0) return;

      const winners = results
        .filter((a) => a && a.ok)
        .sort((a, b) => (b.score - a.score) || (a.index - b.index));
      finishWithWinner(winners.length > 0 ? winners[0].index : -1);
    };

    urls.forEach((url, index) => {
      (async () => {
        let client = null;
        try {
          client = new StreamableHttpClient(url, { clientName, env });
          clients[index] = client;
          const serverInfo = await client.connect(probeTimeoutMs);
          if (settled) {
            client.close().catch(() => {});
            return;
          }
          results[index] = { ok: true, client, serverInfo, index, score: scoreServerInfo(serverInfo) };
        } catch {
          results[index] = { ok: false, client: null, index, score: 0 };
        } finally {
          remaining--;
          trySettle();
        }
      })();
    });
  });
}
