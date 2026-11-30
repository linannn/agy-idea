#!/usr/bin/env node
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  canonicalizePath,
  extractOpenProjectsFromError,
  findDisabledMcpPlugins,
  inferProjectRootFromPath,
  isNoSuitableProjectError,
  loadActiveWorkspaceHint,
  matchOpenProjectRoot,
  resolveDataDir,
} from './discovery.mjs';
import { discoverAndConnectIdeaClient } from './stream-client.mjs';
import {
  assertUpstreamToolAllowed,
  BLOCKED_UPSTREAM_TOOLS,
  findToolDefinition,
  getExposedMcpTools,
} from './tool-catalog.mjs';

const BRIDGE_NAME = 'agy-idea';
const BRIDGE_VERSION = '1.0.0';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const LONG_RUNNING_UPSTREAM_TOOLS = new Set([
  'execute_run_configuration',
  'build_project',
  'xdebug_start_debugger_session',
  'xdebug_control_session',
  'xdebug_run_to_line',
]);
const NON_IDEMPOTENT_UPSTREAM_TOOLS = new Set([
  'execute_run_configuration',
  'build_project',
  'rename_refactoring',
  'reformat_file',
  'xdebug_start_debugger_session',
  'xdebug_control_session',
  'xdebug_run_to_line',
  'xdebug_set_variable',
]);

function isRecoverableConnectionError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'EHOSTUNREACH') {
    return true;
  }
  const msg = String(err.message || '');
  if (/timed out/i.test(msg)) {
    return false;
  }
  return /ECONNREFUSED|ECONNRESET|socket hang up|HTTP 404/i.test(msg);
}

export class IdeaBridgeRouter {
  constructor(options = {}) {
    this.env = options.env || process.env;
    this.dataDir = options.dataDir || resolveDataDir(this.env);
    this.probeTimeoutMs = options.probeTimeoutMs || 300;
    this.client = null;
    this.knownOpenProjects = [];
    this.upstreamRoots = [];
  }

  setUpstreamRoots(roots = []) {
    const paths = [];
    for (const r of roots) {
      const uri = typeof r === 'string' ? r : r?.uri;
      if (uri) {
        const canon = canonicalizePath(uri);
        if (canon) paths.push(canon);
      }
    }
    this.upstreamRoots = [...new Set(paths)];
  }

  async ensureIdeaClient() {
    if (this.client && this.client.initialized) {
      return this.client;
    }
    this.client = await discoverAndConnectIdeaClient({
      env: this.env,
      probeTimeoutMs: this.probeTimeoutMs,
      clientName: BRIDGE_NAME,
    });
    return this.client;
  }

  _collectCandidatePaths(toolDef, rawArgs) {
    const candidates = [];
    if (typeof rawArgs?.projectPath === 'string' && rawArgs.projectPath.trim()) {
      candidates.push(rawArgs.projectPath.trim());
    }
    const argHints = toolDef.extractPathHints ? toolDef.extractPathHints(rawArgs) : [];
    for (const h of argHints) {
      if (typeof h === 'string' && h.trim()) {
        const inferred = inferProjectRootFromPath(h);
        if (inferred) candidates.push(inferred);
        candidates.push(h);
      }
    }
    for (const root of this.upstreamRoots) {
      candidates.push(root);
    }
    const wsHint = loadActiveWorkspaceHint(this.dataDir);
    for (const ws of wsHint.workspacePaths) {
      candidates.push(ws);
    }
    if (wsHint.cwd) {
      candidates.push(wsHint.cwd);
    }
    const procCwd = process.cwd();
    const home = homedir();
    if (procCwd && procCwd !== '/' && procCwd !== home) {
      const inferredFromCwd = inferProjectRootFromPath(procCwd);
      if (inferredFromCwd) candidates.push(inferredFromCwd);
      candidates.push(procCwd);
    }
    return [...new Set(candidates.map((c) => canonicalizePath(c)).filter(Boolean))];
  }

  _selectProjectRoot(toolDef, rawArgs) {
    if (typeof rawArgs?.projectPath === 'string' && rawArgs.projectPath.trim()) {
      return canonicalizePath(rawArgs.projectPath.trim());
    }

    const candidates = this._collectCandidatePaths(toolDef, rawArgs);
    if (this.knownOpenProjects.length > 0) {
      const matched = matchOpenProjectRoot(this.knownOpenProjects, candidates);
      if (matched) return matched;
    }

    // Prefer inferred project root from explicit file paths first
    const argHints = toolDef.extractPathHints ? toolDef.extractPathHints(rawArgs) : [];
    for (const h of argHints) {
      const inferred = inferProjectRootFromPath(h);
      if (inferred) return inferred;
    }

    // Next: upstream MCP roots or hook-recorded workspace root
    if (this.upstreamRoots.length > 0) {
      return inferProjectRootFromPath(this.upstreamRoots[0]) || this.upstreamRoots[0];
    }
    const wsHint = loadActiveWorkspaceHint(this.dataDir);
    if (wsHint.workspacePaths.length > 0) {
      return inferProjectRootFromPath(wsHint.workspacePaths[0]) || canonicalizePath(wsHint.workspacePaths[0]);
    }
    if (wsHint.cwd) {
      return inferProjectRootFromPath(wsHint.cwd) || canonicalizePath(wsHint.cwd);
    }
    const procCwd = process.cwd();
    if (procCwd && procCwd !== '/' && procCwd !== homedir()) {
      return inferProjectRootFromPath(procCwd) || canonicalizePath(procCwd);
    }
    return '';
  }

  async callCuratedTool(toolName, rawArgs = {}) {
    if (BLOCKED_UPSTREAM_TOOLS.has(toolName)) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `[agy-idea] Tool "${toolName}" is blocked to protect Antigravity native file editing and Agy Diff tracking.`,
          },
        ],
      };
    }

    const toolDef = findToolDefinition(toolName, this.env, this.dataDir);
    if (!toolDef) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[agy-idea] Unknown tool: ${toolName}` }],
      };
    }

    let client = await this.ensureIdeaClient();
    if (!client) {
      const disabledPlugins = findDisabledMcpPlugins(this.env);
      const disabledHint = disabledPlugins.length > 0
        ? ` Detected bundled plugin disabled in ${disabledPlugins.join(', ')} — re-enable "MCP Server" in Settings | Plugins first, then`
        : ' Open the project in IntelliJ IDEA (2026.2+) and';
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text:
              '[agy-idea] IntelliJ IDEA MCP Server is not reachable on 127.0.0.1.'
              + disabledHint
              + ' enable Settings | Tools | MCP Server (recommended: also check Enable Brave Mode), or use native Antigravity tools.',
          },
        ],
      };
    }

    const executeWithRoot = async (activeClient, projectRoot) => {
      const steps = toolDef.buildSteps(rawArgs || {}, projectRoot);
      const stepResults = [];

      for (const step of steps) {
        assertUpstreamToolAllowed(step.tool);
        const callArgs = { ...step.args };
        if (projectRoot && !callArgs.projectPath) {
          callArgs.projectPath = projectRoot;
        }
        const defaultTimeoutMs = LONG_RUNNING_UPSTREAM_TOOLS.has(step.tool) ? 65_000 : 35_000;
        const timeoutMs = Number.isInteger(callArgs.timeout)
          ? Math.max(callArgs.timeout + 5_000, 10_000)
          : defaultTimeoutMs;
        const res = await activeClient.callTool(step.tool, callArgs, timeoutMs);
        stepResults.push({ tool: step.tool, res });
        if (res?.isError) {
          return { failedStep: res, stepResults };
        }
      }
      return { failedStep: null, stepResults };
    };

    const initialRoot = this._selectProjectRoot(toolDef, rawArgs);
    const plannedSteps = toolDef.buildSteps(rawArgs || {}, initialRoot);
    const canReplayOnDisconnect = plannedSteps.every((s) => !NON_IDEMPOTENT_UPSTREAM_TOOLS.has(s.tool));
    let outcome;
    try {
      outcome = await executeWithRoot(client, initialRoot);
    } catch (connErr) {
      if (!isRecoverableConnectionError(connErr)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `[agy-idea] IDEA MCP call failed: ${connErr.message}` }],
        };
      }
      // Connection dropped or IDEA changed port — reset client; only replay idempotent read/analysis tools
      this.client = null;
      if (!canReplayOnDisconnect && connErr.code !== 'ECONNREFUSED') {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `[agy-idea] Connection to IntelliJ IDEA dropped during "${toolName}" (${connErr.message}). Not auto-replaying to avoid duplicate execution.`,
            },
          ],
        };
      }
      client = await this.ensureIdeaClient();
      if (!client) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `[agy-idea] Lost connection to IntelliJ IDEA MCP Server (${connErr.message}). Please verify IDEA is running.`,
            },
          ],
        };
      }
      try {
        outcome = await executeWithRoot(client, initialRoot);
      } catch (retryErr) {
        return {
          isError: true,
          content: [{ type: 'text', text: `[agy-idea] IDEA MCP call failed: ${retryErr.message}` }],
        };
      }
    }

    // Self-healing retry when multiple projects or nested module roots cause noSuitableProjectError
    if (outcome.failedStep && isNoSuitableProjectError(outcome.failedStep)) {
      const openProjects = extractOpenProjectsFromError(outcome.failedStep);
      if (openProjects.length > 0) {
        this.knownOpenProjects = openProjects;
        const candidates = this._collectCandidatePaths(toolDef, rawArgs);
        const matchedRoot = matchOpenProjectRoot(openProjects, candidates);
        if (matchedRoot && matchedRoot !== initialRoot) {
          try {
            outcome = await executeWithRoot(client, matchedRoot);
          } catch (err) {
            return {
              isError: true,
              content: [{ type: 'text', text: `[agy-idea] IDEA MCP retry failed: ${err.message}` }],
            };
          }
        } else if (!matchedRoot) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  `[agy-idea] Current workspace is not open in IntelliJ IDEA. `
                  + `Currently open IDEA project(s): ${openProjects.join(', ')}. `
                  + `Open this project in IDEA or pass explicit \`projectPath\`.`,
              },
            ],
          };
        }
      }
    }

    if (outcome.failedStep) {
      return outcome.failedStep;
    }

    if (outcome.stepResults.length === 1) {
      return outcome.stepResults[0].res;
    }

    // Merge multi-step tool results cleanly (e.g., idea_open_editors with open_file_in_editor, or idea_project_structure)
    const combinedContent = [];
    for (const { tool, res } of outcome.stepResults) {
      if (Array.isArray(res?.content)) {
        for (const item of res.content) {
          if (item?.type === 'text' && item.text && item.text !== 'kotlin.Unit') {
            combinedContent.push({
              type: 'text',
              text: outcome.stepResults.length > 1 ? `[${tool}]\n${item.text}` : item.text,
            });
          }
        }
      }
    }
    return {
      content: combinedContent.length > 0 ? combinedContent : [{ type: 'text', text: 'OK' }],
    };
  }

  async close() {
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
  }
}

export function startStdioMcpServer({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
} = {}) {
  const router = new IdeaBridgeRouter({ env });
  let framingMode = null; // 'ndjson' | 'content-length'
  let rawBuffer = Buffer.alloc(0);
  let upstreamSupportsRoots = false;
  let nextServerReqId = 1;
  const pendingUpstreamRequests = new Map();

  const writeMessage = (obj) => {
    const json = JSON.stringify(obj);
    if (framingMode === 'content-length') {
      const byteLen = Buffer.byteLength(json, 'utf-8');
      output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  };

  const requestUpstreamRoots = () => {
    if (!upstreamSupportsRoots) return;
    const reqId = `agy_idea_roots_${nextServerReqId++}`;
    pendingUpstreamRequests.set(reqId, 'roots/list');
    writeMessage({
      jsonrpc: '2.0',
      id: reqId,
      method: 'roots/list',
      params: {},
    });
  };

  const handleIncomingMessage = async (msg) => {
    if (!msg || typeof msg !== 'object') return;

    // Handle response to our upstream request (e.g. roots/list)
    if (msg.id !== undefined && msg.method === undefined) {
      const kind = pendingUpstreamRequests.get(msg.id);
      pendingUpstreamRequests.delete(msg.id);
      if (kind === 'roots/list' && Array.isArray(msg.result?.roots)) {
        router.setUpstreamRoots(msg.result.roots);
      }
      return;
    }

    // Handle notifications from upstream client
    if (msg.id === undefined) {
      if (msg.method === 'notifications/initialized') {
        requestUpstreamRoots();
      } else if (msg.method === 'notifications/roots/list_changed') {
        requestUpstreamRoots();
      }
      return;
    }

    const { id, method, params } = msg;

    try {
      if (method === 'initialize') {
        upstreamSupportsRoots = Boolean(params?.capabilities?.roots);
        const requestedVer = String(params?.protocolVersion || '2025-03-26');
        const negotiatedVer = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVer)
          ? requestedVer
          : '2025-03-26';
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiatedVer,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: BRIDGE_NAME,
              version: BRIDGE_VERSION,
            },
          },
        });
        return;
      }

      if (method === 'ping') {
        writeMessage({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        if (String(env.AGY_IDEA_OFFLINE_TOOLS || '').toLowerCase() === 'empty') {
          const client = await router.ensureIdeaClient();
          if (!client) {
            writeMessage({ jsonrpc: '2.0', id, result: { tools: [] } });
            return;
          }
        }
        const tools = getExposedMcpTools(env, router.dataDir);
        writeMessage({ jsonrpc: '2.0', id, result: { tools } });
        return;
      }

      if (method === 'tools/call') {
        const toolName = String(params?.name || '');
        const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const result = await router.callCuratedTool(toolName, toolArgs);
        writeMessage({ jsonrpc: '2.0', id, result });
        return;
      }

      if (method === 'resources/list') {
        writeMessage({ jsonrpc: '2.0', id, result: { resources: [] } });
        return;
      }

      if (method === 'prompts/list') {
        writeMessage({ jsonrpc: '2.0', id, result: { prompts: [] } });
        return;
      }

      writeMessage({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Method not found: ${method}`,
        },
      });
    } catch (err) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: err?.message || 'Internal bridge error',
        },
      });
    }
  };

  const drainBuffer = () => {
    while (rawBuffer.length > 0) {
      if (!framingMode) {
        const preview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 32)).toString('utf-8').trimStart();
        if (!preview) return;
        framingMode = /^content-length:/i.test(preview) ? 'content-length' : 'ndjson';
      }

      if (framingMode === 'content-length') {
        const headerEnd = rawBuffer.indexOf('\r\n\r\n');
        const altHeaderEnd = headerEnd === -1 ? rawBuffer.indexOf('\n\n') : -1;
        const sepPos = headerEnd !== -1 ? headerEnd : altHeaderEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (sepPos === -1) return;

        const headerText = rawBuffer.subarray(0, sepPos).toString('utf-8');
        const lenMatch = /content-length:\s*(\d+)/i.exec(headerText);
        if (!lenMatch) {
          rawBuffer = rawBuffer.subarray(sepPos + sepLen);
          continue;
        }
        const contentLen = Number.parseInt(lenMatch[1], 10);
        const totalNeeded = sepPos + sepLen + contentLen;
        if (rawBuffer.length < totalNeeded) return;

        const bodyText = rawBuffer.subarray(sepPos + sepLen, totalNeeded).toString('utf-8');
        rawBuffer = rawBuffer.subarray(totalNeeded);
        try {
          const parsed = JSON.parse(bodyText);
          handleIncomingMessage(parsed);
        } catch {
          // Ignore malformed JSON frame
        }
      } else {
        const nlIdx = rawBuffer.indexOf('\n');
        if (nlIdx === -1) return;
        const line = rawBuffer.subarray(0, nlIdx).toString('utf-8').trim();
        rawBuffer = rawBuffer.subarray(nlIdx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          handleIncomingMessage(parsed);
        } catch {
          // Ignore malformed line
        }
      }
    }
  };

  input.on('data', (chunk) => {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf-8');
    rawBuffer = rawBuffer.length === 0 ? bufChunk : Buffer.concat([rawBuffer, bufChunk]);
    drainBuffer();
  });

  const shutdown = () => {
    router.close().finally(() => {
      if (input === process.stdin) process.exit(0);
    });
  };

  input.on('end', shutdown);
  if (input === process.stdin) {
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }

  return { router, close: () => router.close() };
}

const isMain = process.argv[1] && canonicalizePath(process.argv[1]) === canonicalizePath(fileURLToPath(import.meta.url));
if (isMain) {
  startStdioMcpServer();
}
