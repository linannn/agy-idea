import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  canonicalizePath,
  extractOpenProjectsFromError,
  getCandidateStreamUrls,
  inferProjectRootFromPath,
  isLoopbackHostname,
  isNoSuitableProjectError,
  isVirtualIdePath,
  loadActiveWorkspaceHints,
  matchOpenProjectRoot,
  matchOpenProjectRoots,
  parseMcpServerXml,
  readPluginConfig,
  toProjectRelativePath,
  validateStreamUrl,
} from '../src/discovery.mjs';
import { runHookEvent, safeConversationKey } from '../src/hook-runner.mjs';
import { IdeaBridgeRouter, startStdioMcpServer } from '../src/mcp-bridge.mjs';
import { discoverAndConnectIdeaClient, StreamableHttpClient } from '../src/stream-client.mjs';
import {
  assertUpstreamToolAllowed,
  BLOCKED_UPSTREAM_TOOLS,
  CORE_TOOL_DEFINITIONS,
  DEBUGGER_CORE_TOOL_DEFINITIONS,
  getExposedMcpTools,
  resolveDebuggerMode,
  sliceIdeaNumberedReadResult,
} from '../src/tool-catalog.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(__dirname);

/**
 * Starts a realistic Mock IntelliJ IDEA 2026.2 `/stream` MCP Server.
 * Supports session IDs, SSE or JSON responses, session expiration (404), and multi-project routing.
 */
async function startMockIdeaServer(options = {}) {
  const preserveRaw = Boolean(options.preserveRawOpenProjects);
  let openProjects = preserveRaw
    ? [...(options.openProjects || [])]
    : (options.openProjects || []).map((p) => canonicalizePath(p));
  const useSse = Boolean(options.useSse);
  let sessionCounter = 1;
  const validSessions = new Set();
  const recordedCalls = [];
  let lintProblemsByRelPath = options.lintProblemsByRelPath || {};

  const server = http.createServer((req, res) => {
    if (req.url !== '/stream') {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (sid) validSessions.delete(sid);
      res.writeHead(204);
      res.end();
      return;
    }

    const accept = String(req.headers.accept || '');
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
      res.writeHead(406, { 'Content-Type': 'text/plain' });
      res.end('Not Acceptable: missing Accept application/json, text/event-stream');
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));

      // Notification handling
      if (body.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }

      if (body.method === 'initialize') {
        const sid = `idea-session-${sessionCounter++}`;
        validSessions.add(sid);
        sendReply(res, sid, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: options.serverName || 'IntelliJ IDEA MCP Server', version: '2026.2.1' },
          },
        });
        return;
      }

      const sid = req.headers['mcp-session-id'];
      if (!sid || !validSessions.has(sid)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Session not found or expired');
        return;
      }

      if (body.method === 'tools/list') {
        sendReply(res, sid, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              { name: 'lint_files' },
              { name: 'read_file' },
              { name: 'apply_patch' },
              { name: 'execute_terminal_command' },
            ],
          },
        });
        return;
      }

      if (body.method === 'tools/call') {
        const { name, arguments: callArgs = {} } = body.params || {};
        recordedCalls.push({ name, args: callArgs, sessionId: sid });

        // Simulate IDEA's exact McpProjectLocationInputs + McpCallInfoKt.noSuitableProjectError
        let resolvedProject = '';
        if (callArgs.projectPath) {
          if (preserveRaw) {
            resolvedProject = openProjects.find((p) => p === callArgs.projectPath) || '';
          } else {
            const canonArg = canonicalizePath(callArgs.projectPath);
            resolvedProject = openProjects.find((p) => p === canonArg) || '';
          }
        } else if (openProjects.length === 1) {
          resolvedProject = openProjects[0];
        }

        if (!resolvedProject && openProjects.length > 0) {
          const openProjectsPayload = {
            projects: openProjects.map((p) => ({ path: p })),
          };
          sendReply(res, sid, {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              isError: true,
              structuredContent: openProjectsPayload,
              content: [
                {
                  type: 'text',
                  text:
                    'No exact project is specified while multiple projects are opened. '
                    + 'You may specify the project path via projectPath parameter when calling a tool.\n'
                    + JSON.stringify(openProjectsPayload),
                },
              ],
            },
          });
          return;
        }

        if (name === 'lint_files') {
          const files = Array.isArray(callArgs.files) ? callArgs.files : [];
          const items = typeof options.lintHandler === 'function'
            ? options.lintHandler(files, resolvedProject, callArgs)
            : files.map((f) => ({
              filePath: f,
              notAnalyzedReason: null,
              timedOut: false,
              problems: lintProblemsByRelPath[f] || [],
            }));
          const payload = { items, more: false };
          sendReply(res, sid, {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              structuredContent: payload,
              content: [{ type: 'text', text: JSON.stringify(payload) }],
            },
          });
          return;
        }

        if (name === 'read_file') {
          if (typeof options.readFileHandler === 'function') {
            const customRes = options.readFileHandler(callArgs, resolvedProject);
            if (customRes?.rpcError) {
              sendReply(res, sid, { jsonrpc: '2.0', id: body.id, error: customRes.rpcError });
              return;
            }
            sendReply(res, sid, { jsonrpc: '2.0', id: body.id, result: customRes });
            return;
          }
          sendReply(res, sid, {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: `// Fernflower decompiled: ${callArgs.file_path}\npackage demo;\npublic class Bar {}`,
                },
              ],
            },
          });
          return;
        }

        if (name === 'search_symbol' && typeof options.searchSymbolHandler === 'function') {
          const customRes = options.searchSymbolHandler(callArgs, resolvedProject);
          sendReply(res, sid, { jsonrpc: '2.0', id: body.id, result: customRes });
          return;
        }

        sendReply(res, sid, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name, args: callArgs }) }],
          },
        });
      }
    });
  });

  function sendReply(res, sid, rpcObj) {
    if (useSse) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'mcp-session-id': sid,
      });
      res.write('event: message\n');
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'debug' } })}\n\n`);
      res.write('event: message\n');
      res.write(`data: ${JSON.stringify(rpcObj)}\n\n`);
      res.end();
    } else {
      const json = JSON.stringify(rpcObj);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'mcp-session-id': sid,
      });
      res.end(json);
    }
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    port,
    url: `http://127.0.0.1:${port}/stream`,
    recordedCalls,
    getSessionCount: () => sessionCounter - 1,
    setOpenProjects(list) {
      openProjects = preserveRaw ? [...list] : list.map((p) => canonicalizePath(p));
    },
    invalidateAllSessions() {
      validSessions.clear();
    },
    setLintProblems(map) {
      lintProblemsByRelPath = map;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('1. discovery: parses mcpServer.xml, prioritizes newest IntelliJIdea port, and normalizes paths', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-disc-'));
  try {
    const oldIdeaOpts = join(tmp, 'IntelliJIdea2026.1', 'options');
    const newIdeaOpts = join(tmp, 'IntelliJIdea2026.2', 'options');
    const pycharmOpts = join(tmp, 'PyCharm2026.2', 'options');
    mkdirSync(oldIdeaOpts, { recursive: true });
    mkdirSync(newIdeaOpts, { recursive: true });
    mkdirSync(pycharmOpts, { recursive: true });

    writeFileSync(
      join(oldIdeaOpts, 'mcpServer.xml'),
      `<application><component name="McpServerSettings"><option name="enableMcpServer" value="true"/><option name="mcpServerPort" value="64901"/></component></application>`,
    );
    writeFileSync(
      join(newIdeaOpts, 'mcpServer.xml'),
      `<application><component name="McpServerSettings"><option name="enableMcpServer" value="true"/><option name="mcpServerPort" value="64922"/><option name="enableBraveMode" value="true"/></component></application>`,
    );
    writeFileSync(
      join(pycharmOpts, 'mcpServer.xml'),
      `<application><component name="McpServerSettings"><option name="enableMcpServer" value="true"/><option name="mcpServerPort" value="64955"/></component></application>`,
    );

    const parsed = parseMcpServerXml(
      `<component name="McpServerSettings"><option value="true" name="enableMcpServer" /><option name="mcpServerPort" value="64922"/></component>`,
    );
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.port, 64922);

    const urls = getCandidateStreamUrls({ AGY_JETBRAINS_CONFIG_DIR: tmp });
    assert.equal(urls[0], 'http://127.0.0.1:64922/stream');
    assert.equal(urls[1], 'http://127.0.0.1:64901/stream');
    assert.equal(urls[2], 'http://127.0.0.1:64955/stream');

    // Path normalization & virtual archive passthrough
    const projRoot = join(tmp, 'my-service');
    const javaFile = join(projRoot, 'src', 'main', 'java', 'com', 'demo', 'OrderService.java');
    mkdirSync(dirname(javaFile), { recursive: true });
    writeFileSync(join(projRoot, 'pom.xml'), '<project/>');
    writeFileSync(javaFile, 'package com.demo; public class OrderService {}');

    assert.equal(toProjectRelativePath(projRoot, javaFile), 'src/main/java/com/demo/OrderService.java');
    assert.equal(inferProjectRootFromPath(javaFile), canonicalizePath(projRoot));

    const jarUri = 'jar:///Users/demo/.m2/repository/org/slf4j/slf4j-api/2.0.9/slf4j-api-2.0.9.jar!/org/slf4j/Logger.class';
    const jrtUri = 'jrt:///Applications/IntelliJ IDEA.app/Contents/jbr!/java.base/java/util/List.class';
    assert.equal(isVirtualIdePath(jarUri), true);
    assert.equal(isVirtualIdePath(jrtUri), true);
    assert.equal(toProjectRelativePath(projRoot, jarUri), jarUri);
    assert.equal(toProjectRelativePath(projRoot, jrtUri), jrtUri);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. tool-catalog: enforces blacklist, strips hijacking prompts, sets 4 eager tools, and toggles debugger group', () => {
  const defaultTools = getExposedMcpTools({ AGY_IDEA_DEBUGGER: 'off' }, '/nonexistent');
  assert.equal(defaultTools.length, 8);

  const exposedNames = new Set(defaultTools.map((t) => t.name));
  assert.ok(exposedNames.has('idea_call_hierarchy'));
  assert.ok(exposedNames.has('idea_diagnostics'));
  assert.ok(exposedNames.has('idea_read_decompiled'));
  assert.ok(exposedNames.has('idea_search_symbol'));
  assert.ok(!exposedNames.has('read_file'), 'Must not collide with native read_file');
  for (const dropped of ['idea_reformat', 'idea_run_configurations', 'idea_open_editors', 'idea_project_structure']) {
    assert.ok(!exposedNames.has(dropped), `Dropped low-frequency tool ${dropped} must not be exposed`);
  }

  for (const blocked of BLOCKED_UPSTREAM_TOOLS) {
    assert.ok(!exposedNames.has(blocked), `Blocked tool ${blocked} must never be exposed`);
    assert.throws(() => assertUpstreamToolAllowed(blocked), /blocked/);
  }

  // Ensure zero prompt-hijacking strings in descriptions
  const serializedSchema = JSON.stringify(defaultTools);
  assert.ok(!serializedSchema.includes('You MUST prefer'));
  assert.ok(!serializedSchema.includes('You have to use'));
  assert.ok(serializedSchema.length < 8_500, `Schema should stay compact (actual=${serializedSchema.length} chars)`);

  // Verify mcp_config.json marks exactly the 4 high-frequency tools as eager
  const mcpConfig = JSON.parse(readFileSync(join(REPO_ROOT, 'mcp_config.json'), 'utf-8'));
  const configuredTools = mcpConfig?.mcpServers?.['agy-idea']?.tools || {};
  const eagerNames = Object.entries(configuredTools)
    .filter(([, cfg]) => cfg?.eager === true)
    .map(([name]) => name)
    .sort();
  assert.deepEqual(eagerNames, ['idea_call_hierarchy', 'idea_diagnostics', 'idea_read_decompiled', 'idea_search_symbol']);

  const withDebugger = getExposedMcpTools({ AGY_IDEA_DEBUGGER: '1' }, '/nonexistent');
  assert.equal(withDebugger.length, 14);
  assert.ok(withDebugger.some((t) => t.name === 'idea_debug_breakpoint'));
});

test('3. stream-client: supports SSE transport, session headers, port drift discovery, and 404 session recovery', async () => {
  const mock = await startMockIdeaServer({ useSse: true });
  try {
    // Port drift discovery: first port closed, second port is mock IDEA
    const discovered = await discoverAndConnectIdeaClient({
      env: { AGY_IDEA_PORTS: `65499,${mock.port}` },
      probeTimeoutMs: 400,
    });
    assert.ok(discovered, 'Should discover active mock IDEA port');
    assert.ok(discovered.sessionId?.startsWith('idea-session-'));
    const firstSessionId = discovered.sessionId;

    const decompiled = await discovered.callTool('read_file', {
      file_path: 'jar:///repo/foo.jar!/demo/Bar.class',
    });
    assert.match(decompiled.content[0].text, /Fernflower decompiled/);

    // Simulate IDEA restart invalidating session -> HTTP 404 -> transparent re-init & retry
    mock.invalidateAllSessions();
    const afterRestart = await discovered.callTool('read_file', {
      file_path: 'jrt:///jdk!/java.base/java/lang/String.class',
    });
    assert.match(afterRestart.content[0].text, /java\/lang\/String\.class/);
    assert.notEqual(discovered.sessionId, firstSessionId, 'Should acquire a fresh session ID after 404');

    await discovered.close();
  } finally {
    await mock.close();
  }
});

test('4. mcp-bridge: multi-project OpenProjects self-healing, path relativization, jar passthrough, and offline fallback', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-bridge-'));
  const monorepoRoot = join(tmp, 'monorepo');
  const serviceA = join(monorepoRoot, 'order-service');
  const serviceB = join(tmp, 'payment-service');
  const orderFile = join(serviceA, 'src', 'main', 'java', 'Order.java');
  mkdirSync(dirname(orderFile), { recursive: true });
  mkdirSync(serviceB, { recursive: true });
  // Put pom.xml at monorepoRoot so initial inference picks monorepoRoot, forcing OpenProjects mismatch & self-healing!
  writeFileSync(join(monorepoRoot, 'pom.xml'), '<project/>');
  writeFileSync(orderFile, 'public class Order {}');

  const mock = await startMockIdeaServer({
    openProjects: [serviceA, serviceB],
  });

  try {
    const router = new IdeaBridgeRouter({
      env: { AGY_IDEA_MCP_URL: mock.url, PLUGIN_DATA: join(tmp, 'data') },
    });
    router.setUpstreamRoots([pathToFileURL(monorepoRoot).href]);

    // First call hits monorepoRoot -> IDEA returns OpenProjects [serviceA, serviceB] -> bridge matches serviceA,
    // re-relativizes Order.java to "src/main/java/Order.java", and succeeds transparently!
    const diagRes = await router.callCuratedTool('idea_diagnostics', {
      files: [orderFile],
    });
    assert.ok(!diagRes.isError, 'Should auto-resolve multi-project root and succeed');
    const lastCall = mock.recordedCalls.at(-1);
    assert.equal(lastCall.name, 'lint_files');
    assert.equal(lastCall.args.projectPath, canonicalizePath(serviceA));
    assert.deepEqual(lastCall.args.files, ['src/main/java/Order.java']);

    // Decompiled JAR path must NOT be mangled by path relativization
    const jarPath = 'jar:///Users/me/.gradle/caches/spring-core-6.2.jar!/org/springframework/core/SpringVersion.class';
    const decompRes = await router.callCuratedTool('idea_read_decompiled', {
      file_path: jarPath,
    });
    assert.ok(!decompRes.isError);
    assert.equal(mock.recordedCalls.at(-1).args.file_path, jarPath);

    // Multi-step composite tool: idea_debug_stack merges xdebug_get_stack + xdebug_get_frame_values
    const debugRouter = new IdeaBridgeRouter({
      env: { AGY_IDEA_MCP_URL: mock.url, PLUGIN_DATA: join(tmp, 'data'), AGY_IDEA_DEBUGGER: '1' },
    });
    const stackRes = await debugRouter.callCuratedTool('idea_debug_stack', {
      sessionId: 's1',
      projectPath: serviceA,
    });
    assert.ok(!stackRes.isError);
    assert.equal(stackRes.content.length, 2);
    assert.match(stackRes.content[0].text, /\[xdebug_get_stack\]/);
    assert.match(stackRes.content[1].text, /\[xdebug_get_frame_values\]/);
    await debugRouter.close();

    await router.close();

    // Offline graceful handling when IDEA is closed
    const offlineRouter = new IdeaBridgeRouter({
      env: { AGY_IDEA_PORTS: '65498', PLUGIN_DATA: join(tmp, 'data') },
      probeTimeoutMs: 120,
    });
    const offlineRes = await offlineRouter.callCuratedTool('idea_search_symbol', { q: 'Order' });
    assert.equal(offlineRes.isError, true);
    assert.match(offlineRes.content[0].text, /not reachable/);
  } finally {
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. stdio protocol: handles both NDJSON and Content-Length framing + upstream roots/list handshake', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-stdio-'));
  const projDir = join(tmp, 'app');
  mkdirSync(projDir, { recursive: true });
  const mock = await startMockIdeaServer({ openProjects: [projDir] });

  try {
    // Test A: Real child process over standard MCP NDJSON
    const child = spawn(process.execPath, [join(REPO_ROOT, 'src', 'mcp-bridge.mjs')], {
      env: {
        ...process.env,
        AGY_IDEA_MCP_URL: mock.url,
        PLUGIN_DATA: join(tmp, 'data'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses = new Map();
    let stdoutBuf = '';
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'roots/list' && msg.id !== undefined) {
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { roots: [{ uri: pathToFileURL(projDir).href, name: 'app' }] },
            })}\n`,
          );
        } else if (msg.id !== undefined) {
          responses.set(msg.id, msg);
        }
      }
    });

    const waitForId = async (id) => {
      for (let i = 0; i < 60; i++) {
        if (responses.has(id)) return responses.get(id);
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for response id=${id}`);
    };

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: { roots: { listChanged: true } } },
      })}\n`,
    );
    const initReply = await waitForId(1);
    assert.equal(initReply.result.serverInfo.name, 'agy-idea');

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    const listReply = await waitForId(2);
    assert.equal(listReply.result.tools.length, 8);

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'idea_search_symbol', arguments: { q: 'App' } },
      })}\n`,
    );
    const callReply = await waitForId(3);
    assert.ok(!callReply.result.isError);

    child.stdin.end();
    await new Promise((resolve) => child.on('exit', resolve));

    // Test B: In-memory stream with Content-Length framing
    const input = new PassThrough();
    const output = new PassThrough();
    const serverHandle = startStdioMcpServer({
      input,
      output,
      env: { AGY_IDEA_MCP_URL: mock.url, PLUGIN_DATA: join(tmp, 'data2') },
    });
    const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' });
    input.write(`Content-Length: ${Buffer.byteLength(pingBody)}\r\n\r\n${pingBody}`);
    const rawOut = await new Promise((resolve) => output.once('data', (d) => resolve(d.toString('utf-8'))));
    assert.match(rawOut, /^Content-Length: \d+\r\n\r\n/);
    assert.match(rawOut, /"id":99/);
    await serverHandle.close();
  } finally {
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. hook-runner: PostToolUse + Stop compile guard, offline pass, and anti-infinite-loop cap', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-hooks-'));
  const dataDir = join(tmp, 'plugin-data');
  const projDir = join(tmp, 'java-demo');
  const fooJava = join(projDir, 'src', 'Foo.java');
  const readmeMd = join(projDir, 'README.md');
  mkdirSync(dirname(fooJava), { recursive: true });
  writeFileSync(join(projDir, 'pom.xml'), '<project/>');
  writeFileSync(fooJava, 'public class Foo { broken(); }');
  writeFileSync(readmeMd, '# readme');

  const mock = await startMockIdeaServer({
    openProjects: [projDir],
    lintProblemsByRelPath: {
      'src/Foo.java': [
        {
          severity: 'ERROR',
          description: "Cannot resolve method 'broken()'",
          lineText: 'public class Foo { broken(); }',
          line: 1,
          column: 20,
        },
      ],
    },
  });

  const env = {
    AGY_IDEA_MCP_URL: mock.url,
    PLUGIN_DATA: dataDir,
    AGY_IDEA_MAX_CONTINUATIONS: '2',
  };

  try {
    // A. Non-JVM edit is ignored -> Stop passes immediately with 0 IDEA calls
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-1',
        workspacePaths: [projDir],
        toolCall: { name: 'edit_file', args: { Path: readmeMd } },
      },
      { env },
    );
    const stopNonJvm = await runHookEvent(
      'Stop',
      { conversationId: 'conv-1', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(stopNonJvm.decision, 'stop');
    assert.equal(mock.recordedCalls.length, 0);

    // B. Failed tool call (error non-empty) is ignored
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-1',
        workspacePaths: [projDir],
        error: 'Target string not found',
        toolCall: { name: 'edit_file', args: { Path: fooJava } },
      },
      { env },
    );
    const stopAfterErr = await runHookEvent(
      'Stop',
      { conversationId: 'conv-1', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(stopAfterErr.decision, 'stop');

    // C. USER_CANCELED termination clears dirty list and allows stop
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-1',
        workspacePaths: [projDir],
        toolCall: { name: 'edit_file', args: { Path: fooJava } },
      },
      { env },
    );
    const stopCanceled = await runHookEvent(
      'Stop',
      { conversationId: 'conv-1', workspacePaths: [projDir], terminationReason: 'USER_CANCELED', continuationActive: false },
      { env },
    );
    assert.equal(stopCanceled.decision, 'stop');

    // D. Normal JVM edit with compile error -> bounces back #1 (decision: "continue")
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-2',
        workspacePaths: [projDir],
        toolCall: { name: 'edit_file', args: { Path: fooJava } },
      },
      { env },
    );
    const bounce1 = await runHookEvent(
      'Stop',
      { conversationId: 'conv-2', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(bounce1.decision, 'continue');
    assert.match(bounce1.reason, /src\/Foo\.java:1:20/);
    assert.match(bounce1.reason, /Cannot resolve method 'broken\(\)'/);

    // E. Agent edits again during continuation #1, still broken -> bounces back #2
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-2',
        workspacePaths: [projDir],
        toolCall: { name: 'edit_file', args: { Path: fooJava } },
      },
      { env },
    );
    const bounce2 = await runHookEvent(
      'Stop',
      { conversationId: 'conv-2', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: true },
      { env },
    );
    assert.equal(bounce2.decision, 'continue');

    // F. Agent edits a 3rd time during same turn, STILL broken -> hits MAX_CONTINUATIONS=2 cap -> allows stop!
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-2',
        workspacePaths: [projDir],
        toolCall: { name: 'edit_file', args: { Path: fooJava } },
      },
      { env },
    );
    const cappedStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-2', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: true },
      { env },
    );
    assert.equal(cappedStop.decision, 'stop', 'Must stop after hitting MAX_CONTINUATIONS cap');

    // G. Fresh user turn (continuationActive: false) resets counter, and when fixed (0 errors), passes cleanly!
    mock.setLintProblems({ 'src/Foo.java': [] });
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-2',
        workspacePaths: [projDir],
        toolCall: { name: 'write_file', args: { Path: fooJava } },
      },
      { env },
    );
    const cleanStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-2', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(cleanStop.decision, 'stop');

    // H. Unopened project in IDEA -> silently passes without blocking user
    const otherProj = join(tmp, 'unopened-java-app');
    const otherJava = join(otherProj, 'src', 'Bar.java');
    mkdirSync(dirname(otherJava), { recursive: true });
    writeFileSync(otherJava, 'public class Bar { syntax error }');
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-3',
        workspacePaths: [otherProj],
        toolCall: { name: 'write_file', args: { Path: otherJava } },
      },
      { env },
    );
    const unopenedStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-3', workspacePaths: [otherProj], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(unopenedStop.decision, 'stop');
  } finally {
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. discovery helpers: matchOpenProjectRoot and extractOpenProjectsFromError edge cases', () => {
  const errPayload = {
    isError: true,
    content: [
      {
        type: 'text',
        text: 'Unable to determine the target project.\n{"projects":[{"path":"/tmp/ws/svc-a"},{"path":"/tmp/ws/svc-b"}]}',
      },
    ],
  };
  const extracted = extractOpenProjectsFromError(errPayload);
  assert.deepEqual(extracted, ['/tmp/ws/svc-a', '/tmp/ws/svc-b']);
  assert.equal(
    matchOpenProjectRoot(extracted, ['/tmp/ws/svc-b/src/Main.java']),
    canonicalizePath('/tmp/ws/svc-b'),
  );
});

test('8. safety regressions: non-idempotent tools never replay on timeout, and concurrent PostToolUse edits never drop files', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-reg-'));
  const projDir = join(tmp, 'svc');
  const fileA = join(projDir, 'src', 'A.java');
  const fileB = join(projDir, 'src', 'B.java');
  mkdirSync(dirname(fileA), { recursive: true });
  writeFileSync(join(projDir, 'pom.xml'), '<project/>');
  writeFileSync(fileA, 'class A {}');
  writeFileSync(fileB, 'class B {}');

  let runExecCount = 0;
  const slowServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
      if (body.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sid-1' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'IntelliJ IDEA' } },
          }),
        );
        return;
      }
      if (body.method === 'tools/call' && body.params?.name === 'execute_run_configuration') {
        runExecCount++;
        // Drop socket mid-execution to verify non-idempotent execute_run is NOT replayed
        req.socket.destroy();
      }
    });
  });

  await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
  const { port } = slowServer.address();

  try {
    const router = new IdeaBridgeRouter({
      env: { AGY_IDEA_MCP_URL: `http://127.0.0.1:${port}/stream`, PLUGIN_DATA: join(tmp, 'data') },
    });
    const res = await router.callCuratedTool('idea_execute_run', { configurationName: 'AllTests' });
    assert.equal(res.isError, true);
    assert.equal(runExecCount, 1, 'Must NOT replay non-idempotent execute_run_configuration on mid-flight disconnect');
    await router.close();

    // Concurrent PostToolUse appends preserve both files
    const dataDir = join(tmp, 'hook-data');
    const mock = await startMockIdeaServer({
      openProjects: [projDir],
      lintProblemsByRelPath: {
        'src/A.java': [{ severity: 'ERROR', description: 'Err A', line: 1, column: 1 }],
        'src/B.java': [{ severity: 'ERROR', description: 'Err B', line: 2, column: 3 }],
      },
    });
    const env = { AGY_IDEA_MCP_URL: mock.url, PLUGIN_DATA: dataDir };
    try {
      await Promise.all([
        runHookEvent('PostToolUse', { conversationId: 'conv-par', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileA } } }, { env }),
        runHookEvent('PostToolUse', { conversationId: 'conv-par', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileB } } }, { env }),
      ]);
      const stopRes = await runHookEvent(
        'Stop',
        { conversationId: 'conv-par', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        { env },
      );
      assert.equal(stopRes.decision, 'continue');
      assert.match(stopRes.reason, /src\/A\.java:1:1/);
      assert.match(stopRes.reason, /src\/B\.java:2:3/);
    } finally {
      await mock.close();
    }
  } finally {
    await new Promise((resolve) => slowServer.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('9. real IDEA 2026.2.1 contract: every mapped upstream tool and generated argument matches live schema snapshot', () => {
  const fixture = JSON.parse(
    readFileSync(join(REPO_ROOT, 'test', 'fixtures', 'idea-2026.2-schema.json'), 'utf-8'),
  );
  const realTools = fixture.tools;

  const fakeRepo = join(tmpdir(), 'agy-idea-contract-repo');
  const fakeJava = join(fakeRepo, 'src', 'A.java');
  const fakeSrcDir = join(fakeRepo, 'src');
  const sampleArgsByTool = {
    idea_diagnostics: { files: [fakeJava], min_severity: 'warning', timeout: 5000 },
    idea_read_decompiled: { file_path: 'jrt:///jdk!/java.base/java/lang/String.class', offset: 0, limit: 20 },
    idea_symbol_info: { filePath: fakeJava, line: 10, column: 5 },
    idea_search_symbol: { q: 'OrderService', paths: [fakeSrcDir], include_external: true, limit: 10 },
    idea_call_hierarchy: { symbolFqn: 'com.demo.A.foo', analysisKind: 'INCOMING_CALLS', depth: 2 },
    idea_rename_symbol: { pathInProject: fakeJava, symbolName: 'oldName', newName: 'newName' },
    idea_execute_run: { filePath: fakeJava, line: 12, timeout: 20000, waitForExit: true },
    idea_build_project: { rebuild: false, filesToRebuild: [fakeJava], timeout: 30000 },
    idea_debug_start: { filePath: fakeJava, line: 12, timeout: 10000 },
    idea_debug_breakpoint: { op: 'set', filePath: fakeJava, line: 12, suspendPolicy: 'ALL' },
    idea_debug_control: { sessionId: 's1', action: 'STEP_OVER', timeout: 5000 },
    idea_debug_stack: { sessionId: 's1', frameIndex: 0, includeValues: true },
    idea_debug_eval: { sessionId: 's1', frameIndex: 0, expression: '1 + 1' },
    idea_debug_status: {},
  };

  for (const def of [...CORE_TOOL_DEFINITIONS, ...DEBUGGER_CORE_TOOL_DEFINITIONS]) {
    assert.ok(realTools[def.upstreamTool], `Upstream tool "${def.upstreamTool}" missing in real IDEA 2026.2.1 schema`);
    const steps = def.buildSteps(sampleArgsByTool[def.name] || {}, fakeRepo);
    for (const step of steps) {
      const upstreamSchema = realTools[step.tool];
      assert.ok(upstreamSchema, `Step tool "${step.tool}" missing in real IDEA 2026.2.1 schema`);
      for (const reqKey of upstreamSchema.required) {
        assert.notEqual(
          step.args[reqKey],
          undefined,
          `Tool "${def.name}" -> "${step.tool}" missing required arg "${reqKey}"`,
        );
      }
      for (const argKey of Object.keys(step.args)) {
        assert.ok(
          upstreamSchema.properties[argKey],
          `Tool "${def.name}" -> "${step.tool}" passed unknown parameter "${argKey}"`,
        );
      }
    }
  }

  // Also verify multi-op branches of idea_debug_breakpoint (remove / list) against schema snapshot
  const bpDef = DEBUGGER_CORE_TOOL_DEFINITIONS.find((d) => d.name === 'idea_debug_breakpoint');
  for (const bpSample of [
    { op: 'remove', filePath: fakeJava, line: 12 },
    { op: 'list', filePath: fakeJava, sessionId: 's1' },
  ]) {
    for (const step of bpDef.buildSteps(bpSample, fakeRepo)) {
      const upstreamSchema = realTools[step.tool];
      assert.ok(upstreamSchema, `Step tool "${step.tool}" missing in schema`);
      for (const argKey of Object.keys(step.args)) {
        assert.ok(upstreamSchema.properties[argKey], `Unknown param "${argKey}" for "${step.tool}"`);
      }
    }
  }

  // Also verify offset=0 is coerced to 1 for IDEA's 1-based ReadToolset
  const decompDef = CORE_TOOL_DEFINITIONS.find((d) => d.name === 'idea_read_decompiled');
  const decompStep = decompDef.buildSteps({ file_path: 'jrt:///jdk!/A.class', offset: 0 }, '/repo')[0];
  assert.equal(decompStep.args.offset, 1);
});

test('10. hook-runner: tracks agy-fast apply_edits (eager/lazy/dryRun/bestEffort) and idea_rename_symbol', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-fast-hook-'));
  const dataDir = join(tmp, 'plugin-data');
  const projDir = join(tmp, 'java-svc');
  const aJava = join(projDir, 'src', 'A.java');
  const bKt = join(projDir, 'src', 'B.kt');
  const readmeMd = join(projDir, 'README.md');
  mkdirSync(dirname(aJava), { recursive: true });
  writeFileSync(join(projDir, 'pom.xml'), '<project/>');
  writeFileSync(aJava, 'public class A { bad(); }');
  writeFileSync(bKt, 'class B { fun f() = missing() }');
  writeFileSync(readmeMd, '# docs');

  const mock = await startMockIdeaServer({
    openProjects: [projDir],
    lintProblemsByRelPath: {
      'src/A.java': [{ severity: 'ERROR', description: 'Cannot resolve bad()', line: 1, column: 18 }],
      'src/B.kt': [{ severity: 'ERROR', description: 'Unresolved reference: missing', line: 1, column: 21 }],
    },
  });
  const env = { AGY_IDEA_MCP_URL: mock.url, PLUGIN_DATA: dataDir };

  try {
    // A. Eager mcp_agy-fast_fast_apply_edits with dryRun: true is skipped (0 IDEA calls)
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-1',
        workspacePaths: [projDir],
        toolCall: {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: { dryRun: true, cwd: projDir, edits: [{ path: 'src/A.java', hunks: [] }] },
        },
      },
      { env },
    );
    const dryRunStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-1', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(dryRunStop.decision, 'stop');
    assert.equal(mock.recordedCalls.length, 0);

    // B. Unrelated call_mcp_tool is ignored with zero IDEA calls
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-1',
        workspacePaths: [projDir],
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'claude-mem-search', ToolName: 'search', Arguments: { query: 'A.java' } },
        },
      },
      { env },
    );
    const unrelatedStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-1', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(unrelatedStop.decision, 'stop');
    assert.equal(mock.recordedCalls.length, 0);

    // C. Eager mcp_agy-fast_fast_apply_edits tracks JVM files via args.cwd and ignores README.md
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-2',
        workspacePaths: [tmp],
        toolCall: {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: {
            cwd: projDir,
            edits: [
              { path: 'src/A.java', hunks: [] },
              { path: 'src/B.kt', hunks: [] },
              { path: 'README.md', hunks: [] },
            ],
          },
        },
      },
      { env },
    );
    const eagerStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-2', workspacePaths: [tmp], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(eagerStop.decision, 'continue');
    assert.match(eagerStop.reason, /src\/A\.java:1:18/);
    assert.match(eagerStop.reason, /src\/B\.kt:1:21/);

    // D. Lazy call_mcp_tool -> agy-fast_fast apply_edits with JSON-stringified Arguments and edits
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-3',
        workspacePaths: [projDir],
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'agy-fast_fast',
            ToolName: 'apply_edits',
            Arguments: JSON.stringify({
              edits: JSON.stringify([{ path: 'src/A.java', hunks: [] }]),
            }),
          },
        },
      },
      { env },
    );
    const lazyStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-3', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(lazyStop.decision, 'continue');
    assert.match(lazyStop.reason, /src\/A\.java:1:18/);

    // E. Atomic apply_edits error is skipped; bestEffort: true with error still checks existing JVM files
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-4',
        workspacePaths: [projDir],
        error: 'Target not found',
        toolCall: {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: { cwd: projDir, edits: [{ path: 'src/A.java', hunks: [] }] },
        },
      },
      { env },
    );
    const atomicErrStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-4', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(atomicErrStop.decision, 'stop');

    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-4',
        workspacePaths: [projDir],
        error: '1 of 2 files failed',
        toolCall: {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: { cwd: projDir, bestEffort: true, edits: [{ path: 'src/A.java', hunks: [] }, { path: 'src/Missing.java', hunks: [] }] },
        },
      },
      { env },
    );
    const bestEffortStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-4', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(bestEffortStop.decision, 'continue');
    assert.match(bestEffortStop.reason, /src\/A\.java:1:18/);

    // E2. verify/bestEffort error explicitly reporting "0 files modified" is skipped
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-4b',
        workspacePaths: [projDir],
        error: 'Validation failed (0 files modified): verify must be a command string',
        toolCall: {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: { cwd: projDir, bestEffort: true, verify: 'npm test', edits: [{ path: 'src/A.java', hunks: [] }] },
        },
      },
      { env },
    );
    const zeroWriteStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-4b', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(zeroWriteStop.decision, 'stop');

    // F. idea_rename_symbol via lazy call_mcp_tool records renamed JVM file (and class rename target + parent root fallback)
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-5',
        workspacePaths: [join(projDir, 'src')],
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'agy-idea_agy-idea',
            ToolName: 'idea_rename_symbol',
            Arguments: { pathInProject: 'src/B.kt', symbolName: 'f', newName: 'g' },
          },
        },
      },
      { env },
    );
    const renameStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-5', workspacePaths: [join(projDir, 'src')], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(renameStop.decision, 'continue');
    assert.match(renameStop.reason, /src\/B\.kt:1:21/);

    // G. Class rename (Foo.java -> Bar.java) tracks newly renamed sibling file even when old path no longer exists
    const barJava = join(projDir, 'src', 'Bar.java');
    writeFileSync(barJava, 'public class Bar { err(); }');
    mock.setLintProblems({
      'src/Bar.java': [{ severity: 'ERROR', description: 'Cannot resolve err()', line: 1, column: 20 }],
    });
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-6',
        workspacePaths: [projDir],
        toolCall: {
          name: 'idea_rename_symbol',
          args: { pathInProject: pathToFileURL(join(projDir, 'src', 'Foo.java')).href, symbolName: 'Foo', newName: 'Bar' },
        },
      },
      { env },
    );
    const classRenameStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-6', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(classRenameStop.decision, 'continue');
    assert.match(classRenameStop.reason, /src\/Bar\.java:1:20/);

    // H. Class rename from subdirectory workspace with project-relative pathInProject resolves new file against parent project root
    const newJava = join(projDir, 'src', 'New.java');
    writeFileSync(newJava, 'public class New { broken(); }');
    mock.setLintProblems({
      'src/New.java': [{ severity: 'ERROR', description: 'Cannot resolve broken()', line: 1, column: 20 }],
    });
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-7',
        workspacePaths: [join(projDir, 'src')],
        toolCall: {
          name: 'idea_rename_symbol',
          args: { pathInProject: 'src/Old.java', symbolName: 'Old', newName: 'New' },
        },
      },
      { env },
    );
    const subWsClassRenameStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-7', workspacePaths: [join(projDir, 'src')], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(subWsClassRenameStop.decision, 'continue');
    assert.match(subWsClassRenameStop.reason, /src\/New\.java:1:20/);

    // I. Class rename to Unicode identifier (e.g. Old.java -> 订单.java) is tracked on Stop
    const unicodeJava = join(projDir, 'src', '订单.java');
    writeFileSync(unicodeJava, 'public class 订单 { bad(); }');
    mock.setLintProblems({
      'src/订单.java': [{ severity: 'ERROR', description: 'Cannot resolve bad()', line: 1, column: 19 }],
    });
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-8',
        workspacePaths: [projDir],
        toolCall: {
          name: 'idea_rename_symbol',
          args: { pathInProject: 'src/Old.java', symbolName: 'Old', newName: '订单' },
        },
      },
      { env },
    );
    const unicodeClassRenameStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-8', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(unicodeClassRenameStop.decision, 'continue');
    assert.match(unicodeClassRenameStop.reason, /src\/订单\.java:1:19/);

    // J. Path-traversal newName in idea_rename_symbol must still be rejected
    const escapeJava = join(projDir, 'Escape.java');
    writeFileSync(escapeJava, 'public class Escape { err(); }');
    mock.setLintProblems({
      'Escape.java': [{ severity: 'ERROR', description: 'Cannot resolve err()', line: 1, column: 23 }],
    });
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-9',
        workspacePaths: [projDir],
        toolCall: {
          name: 'idea_rename_symbol',
          args: { pathInProject: 'src/Old.java', symbolName: 'Old', newName: '../Escape' },
        },
      },
      { env },
    );
    const traversalRenameStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-fast-9', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(traversalRenameStop.decision, 'stop');

    // K. Multi-root workspace [unopenedA, openedB] sharing relative src/Service.java:
    // Router routes rename to openedB, and PostToolUse + Stop must inspect openedB rather than only unopenedA
    const unopenedProj = join(tmp, 'unopened-java-a');
    mkdirSync(join(unopenedProj, 'src'), { recursive: true });
    writeFileSync(join(unopenedProj, 'pom.xml'), '<project/>');
    writeFileSync(join(unopenedProj, 'src', 'Service.java'), 'public class Service { void oldFn() {} }');
    writeFileSync(join(projDir, 'src', 'Service.java'), 'public class Service { void newFn() { broken(); } }');
    mock.setLintProblems({
      'src/Service.java': [{ severity: 'ERROR', description: 'Cannot resolve broken()', line: 1, column: 39 }],
    });
    const renameRouter = new IdeaBridgeRouter({ env });
    renameRouter.setUpstreamRoots([unopenedProj, projDir]);
    const routedRename = await renameRouter.callCuratedTool('idea_rename_symbol', {
      pathInProject: 'src/Service.java',
      symbolName: 'oldFn',
      newName: 'newFn',
    });
    assert.ok(!routedRename.isError, 'Router should self-heal rename_refactoring to the only open project B');
    assert.equal(mock.recordedCalls.at(-1).name, 'rename_refactoring');
    assert.equal(mock.recordedCalls.at(-1).args.projectPath, canonicalizePath(projDir));
    await renameRouter.close();

    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-fast-10',
        workspacePaths: [unopenedProj, projDir],
        toolCall: {
          name: 'idea_rename_symbol',
          args: { pathInProject: 'src/Service.java', symbolName: 'oldFn', newName: 'newFn' },
        },
      },
      { env },
    );
    const multiRootRenameStop = await runHookEvent(
      'Stop',
      {
        conversationId: 'conv-fast-10',
        workspacePaths: [unopenedProj, projDir],
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      { env },
    );
    assert.equal(multiRootRenameStop.decision, 'continue');
    assert.match(multiRootRenameStop.reason, /src\/Service\.java:1:39/);

    // Once openedB is fixed, follow-up Stop must pass even though unopenedA remains closed
    mock.setLintProblems({});
    const multiRootFixedStop = await runHookEvent(
      'Stop',
      {
        conversationId: 'conv-fast-10',
        workspacePaths: [unopenedProj, projDir],
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: true,
      },
      { env },
    );
    assert.equal(multiRootFixedStop.decision, 'stop');
  } finally {
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('11. multi-session workspace isolation: ignores non-JVM repos, detects concurrent JVM ambiguity, and clarifies errors', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-multi-ws-'));
  const dataDir = join(tmp, 'plugin-data');
  const svcA = join(tmp, 'kwai-production');
  const svcB = join(tmp, 'kwai-lever');
  const svcC = join(tmp, 'unopened-java-svc');
  const pyRepo = join(tmp, 'oversea-video-recreate');
  const pyCharmRepo = join(tmp, 'pycharm-ml-service');
  const webStormRepo = join(tmp, 'web-dashboard');
  const plainIdeaJava = join(tmp, 'plain-idea-java');
  const mixedJvmWeb = join(tmp, 'mixed-jvm-web');

  for (const dir of [svcA, svcB, svcC]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pom.xml'), '<project/>');
  }
  mkdirSync(pyRepo, { recursive: true });
  writeFileSync(join(pyRepo, 'app.py'), 'print("hi")\n');
  mkdirSync(join(pyCharmRepo, '.idea'), { recursive: true });
  writeFileSync(join(pyCharmRepo, 'pyproject.toml'), '[project]\nname = "ml"\n');
  mkdirSync(join(webStormRepo, '.idea'), { recursive: true });
  writeFileSync(join(webStormRepo, 'package.json'), '{"name":"web"}\n');
  mkdirSync(join(plainIdeaJava, '.idea'), { recursive: true });
  mkdirSync(join(mixedJvmWeb, '.idea'), { recursive: true });
  writeFileSync(join(mixedJvmWeb, 'pom.xml'), '<project/>');
  writeFileSync(join(mixedJvmWeb, 'package.json'), '{"name":"mixed"}\n');

  // Verify implicit non-JVM .idea filtering preserves plain IDEA Java, JVM+web repos, and explicit lookups
  assert.equal(inferProjectRootFromPath(pyCharmRepo, { excludeNonJvmIdeaOnly: true }), '');
  assert.equal(inferProjectRootFromPath(webStormRepo, { excludeNonJvmIdeaOnly: true }), '');
  assert.equal(inferProjectRootFromPath(pyCharmRepo), canonicalizePath(pyCharmRepo));
  assert.equal(inferProjectRootFromPath(plainIdeaJava, { excludeNonJvmIdeaOnly: true }), canonicalizePath(plainIdeaJava));
  assert.equal(inferProjectRootFromPath(mixedJvmWeb, { excludeNonJvmIdeaOnly: true }), canonicalizePath(mixedJvmWeb));

  // Seed legacy active-workspace.json with polluted non-JVM repo (including PyCharm .idea/) to verify it is ignored
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'active-workspace.json'),
    JSON.stringify({ workspacePaths: [pyRepo, pyCharmRepo], cwd: pyCharmRepo, updatedAt: Date.now() }),
  );

  const mock = await startMockIdeaServer({ openProjects: [svcA, svcB] });
  const env = { AGY_IDEA_MCP_URL: mock.url, PLUGIN_DATA: dataDir };

  try {
    // A. No JVM session recorded + polluted legacy non-JVM active-workspace.json -> clear "could not auto-determine" error
    assert.deepEqual(loadActiveWorkspaceHints(dataDir).allRoots, []);
    const router0 = new IdeaBridgeRouter({ env });
    const noHintRes = await router0.callCuratedTool('idea_search_symbol', { q: 'EntryConfig' });
    assert.equal(noHintRes.isError, true);
    assert.match(noHintRes.content[0].text, /Could not auto-determine target IntelliJ IDEA project/);
    assert.match(noHintRes.content[0].text, /kwai-production/);
    assert.match(noHintRes.content[0].text, /kwai-lever/);
    await router0.close();

    // B. Session 1 starts in JVM repo svcA; concurrent Python/PyCharm/WebStorm sessions must NOT pollute svcA
    await runHookEvent('SessionStart', { conversationId: 'conv-jvm-a', workspacePaths: [svcA], cwd: svcA }, { env });
    await runHookEvent('SessionStart', { conversationId: 'conv-py', workspacePaths: [pyRepo], cwd: pyRepo }, { env });
    await runHookEvent('SessionStart', { conversationId: 'conv-pycharm', workspacePaths: [pyCharmRepo], cwd: pyCharmRepo }, { env });
    await runHookEvent('SessionStart', { conversationId: 'conv-webstorm', workspacePaths: [webStormRepo], cwd: webStormRepo }, { env });
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-py',
        workspacePaths: [pyRepo],
        cwd: pyRepo,
        toolCall: { name: 'write_file', args: { Path: join(pyRepo, 'app.py') } },
      },
      { env },
    );
    assert.deepEqual(loadActiveWorkspaceHints(dataDir).allRoots, [canonicalizePath(svcA)]);

    // Editing a real .java file inside a .idea + package.json repo DOES confirm it without leaking sibling PyCharm roots
    const adHocJvmWeb = join(tmp, 'adhoc-jvm-web');
    mkdirSync(join(adHocJvmWeb, '.idea'), { recursive: true });
    mkdirSync(join(adHocJvmWeb, 'src'), { recursive: true });
    writeFileSync(join(adHocJvmWeb, 'package.json'), '{"name":"adhoc"}\n');
    const adHocJava = join(adHocJvmWeb, 'src', 'App.java');
    writeFileSync(adHocJava, 'class App {}');
    const adHocDataDir = join(tmp, 'adhoc-plugin-data');
    await runHookEvent(
      'PostToolUse',
      {
        conversationId: 'conv-adhoc',
        workspacePaths: [adHocJvmWeb, pyCharmRepo],
        cwd: adHocJvmWeb,
        toolCall: { name: 'write_file', args: { Path: adHocJava } },
      },
      { env: { ...env, PLUGIN_DATA: adHocDataDir } },
    );
    assert.deepEqual(loadActiveWorkspaceHints(adHocDataDir).allRoots, [canonicalizePath(adHocJvmWeb)]);

    const router1 = new IdeaBridgeRouter({ env });
    const singleJvmRes = await router1.callCuratedTool('idea_search_symbol', { q: 'EntryConfig' });
    assert.ok(!singleJvmRes.isError, 'Non-JVM concurrent session must not break active JVM fallback');
    assert.equal(mock.recordedCalls.at(-1).args.projectPath, canonicalizePath(svcA));
    await router1.close();

    // C. Unopened JVM repo svcC starts in another session -> cross-session fallback must NOT silently route to svcA
    await runHookEvent('SessionStart', { conversationId: 'conv-jvm-c', workspacePaths: [svcC], cwd: svcC }, { env });
    assert.equal(matchOpenProjectRoots([svcA, svcB], [svcA, svcC]).length, 1);
    const router2 = new IdeaBridgeRouter({ env });
    const callsBeforeCrossSession = mock.recordedCalls.length;
    const crossSessionRes = await router2.callCuratedTool('idea_search_symbol', { q: 'EntryConfig' });
    assert.equal(crossSessionRes.isError, true, 'Cross-session fallback with multiple JVM roots must refuse guessing svcA');
    assert.match(crossSessionRes.content[0].text, /Could not auto-determine target IntelliJ IDEA project/);
    assert.match(crossSessionRes.content[0].text, /multiple active sessions span different workspaces/);
    assert.ok(crossSessionRes.content[0].text.includes(mock.url), 'Error should include connected endpoint URL');
    assert.match(crossSessionRes.content[0].text, /AGY_IDEA_MCP_URL/);

    // Subsequent call after caching openProjects must STILL refuse cross-session guessing (including write tools with relative paths)
    const crossSessionRename = await router2.callCuratedTool('idea_rename_symbol', {
      pathInProject: 'src/Order.kt',
      symbolName: 'Order',
      newName: 'OrderV2',
    });
    assert.equal(crossSessionRename.isError, true, 'Relative rename must never silently execute against another session workspace');
    assert.match(crossSessionRename.content[0].text, /multiple active sessions span different workspaces/);
    const crossSessionCalls = mock.recordedCalls.slice(callsBeforeCrossSession);
    assert.ok(
      crossSessionCalls.every((c) => c.args.projectPath !== canonicalizePath(svcA)),
      'Cross-session ambiguity must never execute a tool against svcA',
    );
    await router2.close();

    // D. Second OPEN JVM repo svcB also becomes active -> both svcA and svcB match openProjects -> MUST NOT guess silently!
    await runHookEvent('SessionStart', { conversationId: 'conv-jvm-b', workspacePaths: [svcB], cwd: svcB }, { env });
    assert.equal(matchOpenProjectRoots([svcA, svcB], [svcA, svcB]).length, 2);
    const router3 = new IdeaBridgeRouter({ env });
    const ambiguousRes = await router3.callCuratedTool('idea_search_symbol', { q: 'EntryConfig' });
    assert.equal(ambiguousRes.isError, true);
    assert.match(ambiguousRes.content[0].text, /Multiple active workspaces match open IntelliJ IDEA projects/);
    assert.match(ambiguousRes.content[0].text, /kwai-production/);
    assert.match(ambiguousRes.content[0].text, /kwai-lever/);

    // Explicit projectPath immediately resolves ambiguity without affecting other sessions
    const explicitRes = await router3.callCuratedTool('idea_search_symbol', { q: 'EntryConfig', projectPath: svcB });
    assert.ok(!explicitRes.isError);
    assert.equal(mock.recordedCalls.at(-1).args.projectPath, canonicalizePath(svcB));

    // Explicit unopened projectPath reports exact resolved candidate, connected endpoint, and AGY_IDEA_MCP_URL hint
    const unopenedExplicit = await router3.callCuratedTool('idea_search_symbol', { q: 'EntryConfig', projectPath: svcC });
    assert.equal(unopenedExplicit.isError, true);
    assert.match(unopenedExplicit.content[0].text, /Target workspace is not open in IntelliJ IDEA/);
    assert.match(unopenedExplicit.content[0].text, /from projectPath/);
    assert.match(unopenedExplicit.content[0].text, /unopened-java-svc/);
    assert.ok(unopenedExplicit.content[0].text.includes(mock.url), 'Unopened project error should include connected endpoint URL');
    assert.match(unopenedExplicit.content[0].text, /AGY_IDEA_MCP_URL/);
    await router3.close();
  } finally {
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('12. sequential slicing & batch execution: eliminates IDEA head+tail truncation and batches queries/files concurrently', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-batch-'));
  const svcA = join(tmp, 'svc-a');
  const svcB = join(tmp, 'svc-b');
  mkdirSync(svcA, { recursive: true });
  mkdirSync(svcB, { recursive: true });
  writeFileSync(join(svcA, 'pom.xml'), '<project/>');
  writeFileSync(join(svcB, 'pom.xml'), '<project/>');

  // Helper simulating IntelliJ IDEA 2026.3's exact read_file head(limit/2) + tail(limit/2) truncation
  const makeIdeaReadOutput = (totalLines, offset = 1, limit = 2000) => {
    const start = Math.max(1, offset);
    const remaining = Math.max(0, totalLines - start + 1);
    if (remaining <= limit) {
      const rows = [];
      for (let ln = start; ln <= totalLines; ln++) {
        rows.push(`L${ln}: // line ${ln} content`);
      }
      return `${rows.join('\n')}\n`;
    }
    const headCount = Math.floor(limit / 2);
    const tailCount = limit - headCount;
    const omitted = remaining - headCount - tailCount;
    const rows = [];
    for (let ln = start; ln < start + headCount; ln++) {
      rows.push(`L${ln}: // line ${ln} content`);
    }
    rows.push(`…${omitted} lines truncated…`);
    for (let ln = totalLines - tailCount + 1; ln <= totalLines; ln++) {
      rows.push(`L${ln}: // line ${ln} content`);
    }
    return `${rows.join('\n')}\n`;
  };

  // Unit check on sliceIdeaNumberedReadResult with tight char budget
  const headTailSample = makeIdeaReadOutput(5670, 1, 2000);
  const slicedUnit = sliceIdeaNumberedReadResult(headTailSample, { requestedLimit: 500, maxChars: 240 });
  assert.equal(slicedUnit.isNumbered, true);
  assert.equal(slicedUnit.hitCharBudget, true);
  assert.equal(slicedUnit.totalLines, 5670);
  assert.match(slicedUnit.text, /char budget reached/);
  assert.match(slicedUnit.text, new RegExp(`pass offset=${slicedUnit.shownEnd + 1}`));

  const fileLineCounts = {
    'jar:///m2/userprofile-sources.jar!/JudgeClient.java': 784,
    'jrt:///jdk!/java.base/java/util/Collections.java': 5670,
    'jar:///m2/kconf-sources.jar!/KconfFactory.java': 120,
  };

  const mock = await startMockIdeaServer({
    openProjects: [svcA, svcB],
    readFileHandler(callArgs) {
      const fp = callArgs.file_path;
      if (fp.includes('outside-version')) {
        return {
          isError: true,
          content: [{ type: 'text', text: `File ${fp} is outside project, library, and SDK roots` }],
        };
      }
      const total = fileLineCounts[fp] || 50;
      return {
        content: [{ type: 'text', text: makeIdeaReadOutput(total, callArgs.offset ?? 1, callArgs.limit ?? 2000) }],
      };
    },
    searchSymbolHandler(callArgs) {
      const payload = {
        items: [
          {
            filePath: `jar:///m2/${callArgs.q}.jar!/com/demo/${callArgs.q}.class`,
            startLine: 10,
            startColumn: 1,
            endLine: 80,
            endColumn: 2,
          },
        ],
        more: false,
      };
      return {
        structuredContent: payload,
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      };
    },
  });

  try {
    const router = new IdeaBridgeRouter({
      env: { AGY_IDEA_MCP_URL: mock.url, PLUGIN_DATA: join(tmp, 'data') },
    });

    // A. Single read (offset=90, limit=260) on 784-line file returns exact L90..L349 with zero tail duplication
    const read784 = await router.callCuratedTool('idea_read_decompiled', {
      file_path: 'jar:///m2/userprofile-sources.jar!/JudgeClient.java',
      offset: 90,
      limit: 260,
      projectPath: svcA,
    });
    assert.ok(!read784.isError);
    const txt784 = read784.content[0].text;
    assert.ok(txt784.startsWith('L90: '), 'Should start at L90');
    assert.ok(txt784.includes('L349: '), 'Should include exact L349');
    assert.ok(!txt784.includes('L350: '), 'Must not include L350');
    assert.ok(!txt784.includes('L784: '), 'Must not leak IDEA head+tail duplicated EOF lines');
    assert.ok(!txt784.includes('lines truncated…'), 'Must strip upstream middle truncation marker');
    assert.match(txt784, /Lines 90-349 of 784; 435 more lines, pass offset=350 to continue\./);
    assert.ok(mock.recordedCalls.at(-1).args.limit >= 2000, 'Bridge must inflate upstream limit to keep head intact');

    // B. Single read (offset=1, limit=500) on 5670-line Collections.java where upstream DOES head+tail truncate
    const read5670 = await router.callCuratedTool('idea_read_decompiled', {
      file_path: 'jrt:///jdk!/java.base/java/util/Collections.java',
      offset: 1,
      limit: 500,
      projectPath: svcA,
    });
    assert.ok(!read5670.isError);
    const txt5670 = read5670.content[0].text;
    assert.ok(txt5670.startsWith('L1: '));
    assert.ok(txt5670.includes('L500: '));
    assert.ok(!txt5670.includes('L501: '));
    assert.ok(!txt5670.includes('L5670: '), 'Tail lines from upstream head+tail must be discarded');
    assert.match(txt5670, /Lines 1-500 of 5670; 5170 more lines, pass offset=501 to continue\./);

    // C. Batch idea_read_decompiled with partial error preserves successful entries
    const batchRead = await router.callCuratedTool('idea_read_decompiled', {
      projectPath: svcA,
      files: [
        { file_path: 'jar:///m2/kconf-sources.jar!/KconfFactory.java', offset: 1, limit: 120 },
        { file_path: '/m2/outside-version.jar!/Other.class', offset: 1, limit: 50 },
        { file_path: 'jar:///m2/userprofile-sources.jar!/JudgeClient.java', offset: 1, limit: 40 },
      ],
    });
    assert.ok(!batchRead.isError, 'Partial error in batch read must not discard successful files');
    const batchReadTxt = batchRead.content[0].text;
    assert.match(batchReadTxt, /=== \[1\/3\] jar:\/\/\/m2\/kconf-sources\.jar!\/KconfFactory\.java ===/);
    assert.match(batchReadTxt, /Lines 1-120 of 120 \(EOF\)\./);
    assert.match(batchReadTxt, /=== \[2\/3\] \/m2\/outside-version\.jar!\/Other\.class \(ERROR\) ===/);
    assert.match(batchReadTxt, /outside project, library, and SDK roots/);
    assert.match(batchReadTxt, /=== \[3\/3\] jar:\/\/\/m2\/userprofile-sources\.jar!\/JudgeClient\.java ===/);
    assert.match(batchReadTxt, /Lines 1-40 of 784; 744 more lines, pass offset=41 to continue\./);

    // D. Batch idea_search_symbol queries executes concurrently and merges structured results
    const batchSearch = await router.callCuratedTool('idea_search_symbol', {
      projectPath: svcA,
      queries: ['OrderService', 'KconfFactory', 'JudgeClient'],
      include_external: true,
    });
    assert.ok(!batchSearch.isError);
    const parsedSearch = JSON.parse(batchSearch.content[0].text);
    assert.equal(parsedSearch.results.length, 3);
    assert.deepEqual(parsedSearch.results.map((r) => r.q), ['OrderService', 'KconfFactory', 'JudgeClient']);
    assert.equal(parsedSearch.results[1].items[0].filePath, 'jar:///m2/KconfFactory.jar!/com/demo/KconfFactory.class');

    // E. Validation errors when neither single nor batch field is supplied
    const emptySearch = await router.callCuratedTool('idea_search_symbol', { projectPath: svcA });
    assert.equal(emptySearch.isError, true);
    assert.match(emptySearch.content[0].text, /requires non-empty/);
    const emptyRead = await router.callCuratedTool('idea_read_decompiled', { projectPath: svcA });
    assert.equal(emptyRead.isError, true);
    assert.match(emptyRead.content[0].text, /requires non-empty/);

    // F. Batch self-healing probes only 1 step before retrying all queries on matched root
    const mono = join(tmp, 'mono-only-a');
    const nestedSvc = join(mono, 'svc-nested');
    mkdirSync(nestedSvc, { recursive: true });
    writeFileSync(join(mono, 'pom.xml'), '<project/>');
    const mock2 = await startMockIdeaServer({
      openProjects: [nestedSvc, svcB],
      searchSymbolHandler: (callArgs) => ({
        structuredContent: { items: [{ filePath: `src/${callArgs.q}.java` }], more: false },
        content: [{ type: 'text', text: JSON.stringify({ items: [{ filePath: `src/${callArgs.q}.java` }], more: false }) }],
      }),
    });
    try {
      const healRouter2 = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: mock2.url, PLUGIN_DATA: join(tmp, 'data-heal2') },
      });
      healRouter2.setUpstreamRoots([pathToFileURL(mono).href]);
      const healedBatch = await healRouter2.callCuratedTool('idea_search_symbol', {
        queries: ['Alpha', 'Beta', 'Gamma'],
      });
      assert.ok(!healedBatch.isError);
      // 1 failed probe against mono + 3 successful calls against nestedSvc = 4 total calls (not 3 + 3 = 6)
      assert.equal(mock2.recordedCalls.length, 4);
      assert.equal(mock2.recordedCalls[0].args.projectPath, canonicalizePath(mono));
      assert.equal(mock2.recordedCalls[1].args.projectPath, canonicalizePath(nestedSvc));
      await healRouter2.close();
    } finally {
      await mock2.close();
    }

    await router.close();
  } finally {
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('13. review regressions: relative paths, 1-open-project safety, concurrent 404 recovery, TTL, symlinks, and batch edge cases', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-rev13-'));
  const svcA = join(tmp, 'svc-a');
  const svcB = join(tmp, 'svc-b');
  const svcC = join(tmp, 'svc-c');
  const linkSvcA = join(tmp, 'link-svc-a');
  for (const dir of [svcA, svcB, svcC]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pom.xml'), '<project/>');
  }
  symlinkSync(svcA, linkSvcA, process.platform === 'win32' ? 'junction' : 'dir');

  try {
    // 1. P0 #1: Relative file paths must NOT pollute authoritative hints and must fall back cleanly to active JVM session
    const data1 = join(tmp, 'data-rel');
    const mock1 = await startMockIdeaServer({ openProjects: [svcA, svcB] });
    const env1 = { AGY_IDEA_MCP_URL: mock1.url, PLUGIN_DATA: data1 };
    try {
      await runHookEvent('SessionStart', { conversationId: 'conv-rel', workspacePaths: [svcA], cwd: svcA }, { env: env1 });
      const router = new IdeaBridgeRouter({ env: env1 });
      const relDiag = await router.callCuratedTool('idea_diagnostics', { files: ['src/main/java/Order.java'] });
      assert.ok(!relDiag.isError, 'Relative file path must fall back to recorded active JVM workspace');
      assert.equal(mock1.recordedCalls.at(-1).args.projectPath, canonicalizePath(svcA));
      assert.deepEqual(mock1.recordedCalls.at(-1).args.files, ['src/main/java/Order.java']);
      await router.close();
    } finally {
      await mock1.close();
    }

    // 2. P0 #2: When IDEA has only 1 open project (svcB), unopened active JVM workspace(s) must NEVER silently execute on svcB
    const data2 = join(tmp, 'data-single-open');
    const mock2 = await startMockIdeaServer({ openProjects: [svcB] });
    const env2 = { AGY_IDEA_MCP_URL: mock2.url, PLUGIN_DATA: data2 };
    try {
      await runHookEvent('SessionStart', { conversationId: 'conv-unopened-a', workspacePaths: [svcA], cwd: svcA }, { env: env2 });
      const router = new IdeaBridgeRouter({ env: env2 });
      const firstTry = await router.callCuratedTool('idea_search_symbol', { q: 'Foo' });
      assert.equal(firstTry.isError, true, 'First call from unopened svcA must not silently query svcB');
      const secondTry = await router.callCuratedTool('idea_search_symbol', { q: 'Foo' });
      assert.equal(secondTry.isError, true, 'Second call after caching openProjects=[svcB] must STILL refuse silently querying svcB');

      // Two unopened active JVM sessions [svcA, svcC] with 1 open project [svcB] must also refuse silently querying svcB
      await runHookEvent('SessionStart', { conversationId: 'conv-unopened-c', workspacePaths: [svcC], cwd: svcC }, { env: env2 });
      const routerFresh = new IdeaBridgeRouter({ env: env2 });
      const twoUnopened = await routerFresh.callCuratedTool('idea_search_symbol', { q: 'Foo' });
      assert.equal(twoUnopened.isError, true, 'Two unopened active sessions must probe and refuse querying svcB');
      assert.match(twoUnopened.content[0].text, /Could not auto-determine target IntelliJ IDEA project/);

      // Even if IDEA opens svcA, two separate sessions [svcA, svcC] must still require explicit projectPath
      mock2.setOpenProjects([svcA]);
      const routerCross = new IdeaBridgeRouter({ env: env2 });
      const crossBlocked = await routerCross.callCuratedTool('idea_search_symbol', { q: 'Foo' });
      assert.equal(crossBlocked.isError, true, 'Two separate sessions must not silently route relative requests to svcA');
      assert.match(crossBlocked.content[0].text, /multiple active sessions span different workspaces/);
      await routerCross.close();

      // Single multi-root session [svcA, svcC] still self-heals cleanly to the uniquely open svcA
      const dataMultiRoot = join(tmp, 'data-single-session-multiroot');
      const envMultiRoot = { AGY_IDEA_MCP_URL: mock2.url, PLUGIN_DATA: dataMultiRoot };
      await runHookEvent('SessionStart', { conversationId: 'conv-multiroot', workspacePaths: [svcA, svcC], cwd: svcA }, { env: envMultiRoot });
      const routerHeal = new IdeaBridgeRouter({ env: envMultiRoot });
      const healedSingle = await routerHeal.callCuratedTool('idea_search_symbol', { q: 'Foo' });
      assert.ok(!healedSingle.isError, 'Single multi-root session should uniquely self-heal to open svcA');
      assert.equal(mock2.recordedCalls.at(-1).args.projectPath, canonicalizePath(svcA));
      await routerHeal.close();

      // Two separate sessions pointing at the SAME workspace svcA have no cross-project ambiguity
      const dataSameRoot = join(tmp, 'data-two-sessions-same-root');
      const envSameRoot = { AGY_IDEA_MCP_URL: mock2.url, PLUGIN_DATA: dataSameRoot };
      await runHookEvent('SessionStart', { conversationId: 'conv-same-1', workspacePaths: [svcA], cwd: svcA }, { env: envSameRoot });
      await runHookEvent('SessionStart', { conversationId: 'conv-same-2', workspacePaths: [svcA], cwd: svcA }, { env: envSameRoot });
      const routerSame = new IdeaBridgeRouter({ env: envSameRoot });
      const sameRes = await routerSame.callCuratedTool('idea_search_symbol', { q: 'Foo' });
      assert.ok(!sameRes.isError, 'Multiple sessions sharing one identical JVM root should route cleanly to svcA');
      assert.equal(mock2.recordedCalls.at(-1).args.projectPath, canonicalizePath(svcA));
      await routerSame.close();

      await routerFresh.close();
      await router.close();
    } finally {
      await mock2.close();
    }

    // 3. P1 #3 + #5: 4 concurrent batch calls hitting HTTP 404 coalesce onto 1 reconnect, and McpRpcError on 1 item keeps others
    const mock3 = await startMockIdeaServer({
      openProjects: [svcA],
      readFileHandler(callArgs) {
        if (callArgs.file_path.includes('Boom.class')) {
          return { rpcError: { code: -32000, message: 'Decompiler exploded' } };
        }
        return {
          content: [{ type: 'text', text: `L1: // ${callArgs.file_path}\nL2: class Ok {}\n` }],
        };
      },
      searchSymbolHandler(callArgs) {
        if (callArgs.q === 'HugeRaw') {
          return { content: [{ type: 'text', text: 'X'.repeat(40_000) }] };
        }
        return {
          structuredContent: { items: [{ filePath: `src/${callArgs.q}.java` }], more: false },
          content: [{ type: 'text', text: JSON.stringify({ items: [{ filePath: `src/${callArgs.q}.java` }], more: false }) }],
        };
      },
    });
    try {
      const router = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: mock3.url, PLUGIN_DATA: join(tmp, 'data-conc') },
      });
      // Establish initial session (session #1)
      const warm = await router.callCuratedTool('idea_search_symbol', { q: 'Warm', projectPath: svcA });
      assert.ok(!warm.isError);
      assert.equal(mock3.getSessionCount(), 1);

      // Invalidate session -> fire 4 concurrent batch queries -> MUST coalesce into exactly 1 reconnect (total 2 sessions)
      mock3.invalidateAllSessions();
      const after404Batch = await router.callCuratedTool('idea_search_symbol', {
        queries: ['Q1', 'Q2', 'Q3', 'Q4'],
        projectPath: svcA,
      });
      assert.ok(!after404Batch.isError);
      const parsed404 = JSON.parse(after404Batch.content[0].text);
      assert.equal(parsed404.results.length, 4);
      assert.equal(mock3.getSessionCount(), 2, 'Concurrent 404s must coalesce onto a single reconnect session');

      // P1 #5: Non-connection McpRpcError on 1 batch read entry must NOT drop successful sibling entries
      const rpcErrBatch = await router.callCuratedTool('idea_read_decompiled', {
        projectPath: svcA,
        files: [
          { file_path: 'jar:///a.jar!/Good1.class' },
          { file_path: 'jar:///a.jar!/Boom.class' },
          { file_path: 'jar:///a.jar!/Good2.class' },
        ],
      });
      assert.ok(!rpcErrBatch.isError);
      assert.match(rpcErrBatch.content[0].text, /=== \[1\/3\] jar:\/\/\/a\.jar!\/Good1\.class ===/);
      assert.match(rpcErrBatch.content[0].text, /=== \[2\/3\] jar:\/\/\/a\.jar!\/Boom\.class \(ERROR\) ===/);
      assert.match(rpcErrBatch.content[0].text, /Decompiler exploded/);
      assert.match(rpcErrBatch.content[0].text, /=== \[3\/3\] jar:\/\/\/a\.jar!\/Good2\.class ===/);

      // P1 #7: Empty files: [] / queries: [] with single file_path / q stay in single mode; combined file_path + files merges both
      const singleWithEmptyFiles = await router.callCuratedTool('idea_read_decompiled', {
        file_path: 'jar:///a.jar!/Good1.class',
        files: [],
        projectPath: svcA,
      });
      assert.ok(!singleWithEmptyFiles.isError);
      assert.ok(!singleWithEmptyFiles.content[0].text.includes('=== [1/1]'), 'files: [] must not wrap single read in batch header');

      const combinedRead = await router.callCuratedTool('idea_read_decompiled', {
        file_path: 'jar:///a.jar!/Good1.class',
        files: [{ file_path: 'jar:///a.jar!/Good2.class' }],
        projectPath: svcA,
      });
      assert.ok(!combinedRead.isError);
      assert.match(combinedRead.content[0].text, /=== \[1\/2\] jar:\/\/\/a\.jar!\/Good1\.class ===/);
      assert.match(combinedRead.content[0].text, /=== \[2\/2\] jar:\/\/\/a\.jar!\/Good2\.class ===/);

      const singleWithEmptyQueries = await router.callCuratedTool('idea_search_symbol', {
        q: 'Solo',
        queries: [],
        projectPath: svcA,
      });
      assert.ok(!singleWithEmptyQueries.isError);
      assert.ok(!JSON.parse(singleWithEmptyQueries.content[0].text).results, 'queries: [] must stay single-query format');

      // P1 #8: Oversized raw response in batch search is actually truncated under 32_000 chars
      const hugeBatch = await router.callCuratedTool('idea_search_symbol', {
        queries: ['HugeRaw', 'Small'],
        projectPath: svcA,
      });
      assert.ok(!hugeBatch.isError);
      assert.ok(hugeBatch.content[0].text.length <= 32_000, `Batch search must enforce maxChars (actual=${hugeBatch.content[0].text.length})`);
      assert.equal(JSON.parse(hugeBatch.content[0].text).truncated, true);

      await router.close();
    } finally {
      await mock3.close();
    }

    // 4. P1 #4: Stale knownOpenProjects TTL expires and catches newly opened second active project ambiguity (single multi-root session)
    const data4 = join(tmp, 'data-ttl');
    const mock4 = await startMockIdeaServer({ openProjects: [svcA, svcB] });
    const env4 = { AGY_IDEA_MCP_URL: mock4.url, PLUGIN_DATA: data4 };
    try {
      await runHookEvent('SessionStart', { conversationId: 'conv-multi', workspacePaths: [svcA, svcC], cwd: svcA }, { env: env4 });
      const router = new IdeaBridgeRouter({ env: env4, openProjectsCacheTtlMs: 30 });
      const firstOk = await router.callCuratedTool('idea_search_symbol', { q: 'T1' });
      assert.ok(!firstOk.isError);
      assert.equal(mock4.recordedCalls.at(-1).args.projectPath, canonicalizePath(svcA));

      // User opens svcC in IDEA -> after TTL expires, router re-probes and detects ambiguity between svcA and svcC
      mock4.setOpenProjects([svcA, svcB, svcC]);
      await new Promise((r) => setTimeout(r, 45));
      const afterOpenC = await router.callCuratedTool('idea_search_symbol', { q: 'T2' });
      assert.equal(afterOpenC.isError, true);
      assert.match(afterOpenC.content[0].text, /Multiple active workspaces match open IntelliJ IDEA projects/);
      await router.close();
    } finally {
      await mock4.close();
    }

    // 5. P1 #9: Symlinked open project path in IDEA self-heals using IDEA's raw symlink path
    const mockSym = await startMockIdeaServer({
      openProjects: [linkSvcA],
      preserveRawOpenProjects: true,
    });
    try {
      const router = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: mockSym.url, PLUGIN_DATA: join(tmp, 'data-sym') },
      });
      const symRes = await router.callCuratedTool('idea_search_symbol', {
        q: 'SymClass',
        projectPath: svcA, // canonical realpath, while IDEA expects raw symlink path linkSvcA
      });
      assert.ok(!symRes.isError, 'Should self-heal by retrying with IDEA raw symlink openProject path');
      assert.equal(mockSym.recordedCalls.at(-1).args.projectPath, linkSvcA);
      await router.close();
    } finally {
      await mockSym.close();
    }

    // 6. P1 #6: Single/last line exceeding char budget reports EOF without bogus "0 more lines, pass offset=N+1"
    const hugeLastLine = `L10: ${'A'.repeat(1200)}\n`;
    const slicedLast = sliceIdeaNumberedReadResult(hugeLastLine, { requestedLimit: 50, maxChars: 300 });
    assert.match(slicedLast.text, /Lines 10-10 of 10 \(EOF; line truncated at char budget\)\./);
    assert.ok(!slicedLast.text.includes('0 more lines'));
    assert.ok(!slicedLast.text.includes('pass offset=11'));

    // 7. P2 #1 & #6: TTL expiration, invalid updatedAt handling, and Stop hook refreshing read-only JVM session
    const dataTtl = join(tmp, 'data-ws-ttl');
    const wsDir = join(dataTtl, 'workspaces');
    mkdirSync(wsDir, { recursive: true });
    const oldFile = join(wsDir, 'stale.json');
    const oldTs = Date.now() - 3 * 60 * 60 * 1000;
    writeFileSync(oldFile, JSON.stringify({ roots: [svcA], updatedAt: oldTs }));
    const badTsFile = join(wsDir, 'badts.json');
    writeFileSync(badTsFile, JSON.stringify({ roots: [svcB], updatedAt: 'corrupt' }));
    const oldDate = new Date(oldTs);
    utimesSync(badTsFile, oldDate, oldDate);
    assert.deepEqual(loadActiveWorkspaceHints(dataTtl).allRoots, []);

    // Stop hook with read-only workspacePaths refreshes JVM workspace hint without touching IDEA
    await runHookEvent(
      'Stop',
      { conversationId: 'conv-readonly', workspacePaths: [svcA], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env: { PLUGIN_DATA: dataTtl } },
    );
    assert.deepEqual(loadActiveWorkspaceHints(dataTtl).allRoots, [canonicalizePath(svcA)]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('14. full-repo hardening: strict layered routing, loopback guard, stdio framing/in-flight drain, concurrency, and Stop fail-open', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-hard14-'));
  const svcA = join(tmp, 'svc-a');
  const svcB = join(tmp, 'svc-b');
  const svcC = join(tmp, 'svc-c');
  const fileA = join(svcA, 'src', 'A.java');
  const fileB = join(svcB, 'src', 'B.java');
  const fileC = join(svcC, 'src', 'C.java');
  for (const [dir, file] of [[svcA, fileA], [svcB, fileB], [svcC, fileC]]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(join(dir, 'pom.xml'), '<project/>');
    writeFileSync(file, 'class X {}\n');
  }

  try {
    // 1. P0-1: Explicit projectPath / absolute file args MUST NEVER silently fall back to upstreamRoots
    const mock1 = await startMockIdeaServer({ openProjects: [svcA, svcB] });
    try {
      const router = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: mock1.url, PLUGIN_DATA: join(tmp, 'data-layer') },
      });
      router.setUpstreamRoots([pathToFileURL(svcA).href]);

      // Explicit unopened projectPath: svcC must fail cleanly instead of replaying onto upstreamRoots svcA
      const explicitUnopened = await router.callCuratedTool('idea_search_symbol', { q: 'Foo', projectPath: svcC });
      assert.equal(explicitUnopened.isError, true);
      assert.match(explicitUnopened.content[0].text, /Target workspace is not open/);
      assert.match(explicitUnopened.content[0].text, /from projectPath/);
      assert.ok(!mock1.recordedCalls.some((c) => c.args.projectPath === canonicalizePath(svcA)));

      // Absolute file argument inside unopened svcC must fail cleanly instead of replaying onto upstreamRoots svcA
      const fileArgUnopened = await router.callCuratedTool('idea_diagnostics', { files: [fileC] });
      assert.equal(fileArgUnopened.isError, true);
      assert.match(fileArgUnopened.content[0].text, /from file arguments/);
      assert.ok(!mock1.recordedCalls.some((c) => c.args.projectPath === canonicalizePath(svcA)));

      // Cross-project file arguments [fileA, fileB] must report multi-project error
      const crossProjFiles = await router.callCuratedTool('idea_diagnostics', { files: [fileA, fileB] });
      assert.equal(crossProjFiles.isError, true);
      assert.match(crossProjFiles.content[0].text, /File arguments span multiple open IntelliJ IDEA projects/);

      // Multi-root upstreamRoots [svcA, svcB] without explicit projectPath must report ambiguity instead of guessing svcA
      router.setUpstreamRoots([pathToFileURL(svcA).href, pathToFileURL(svcB).href]);
      const multiRootAmbiguous = await router.callCuratedTool('idea_search_symbol', { q: 'Foo' });
      assert.equal(multiRootAmbiguous.isError, true);
      assert.match(multiRootAmbiguous.content[0].text, /Multiple workspace roots match open IntelliJ IDEA projects/);

      // Empty files validation on idea_diagnostics
      const emptyDiag = await router.callCuratedTool('idea_diagnostics', { files: [], projectPath: svcA });
      assert.equal(emptyDiag.isError, true);
      assert.match(emptyDiag.content[0].text, /requires non-empty `files`/);

      await router.close();
    } finally {
      await mock1.close();
    }

    // 2. P0-2: Loopback enforcement & malformed AGY_IDEA_MCP_URL tolerance
    assert.equal(isLoopbackHostname('127.0.0.1'), true);
    assert.equal(isLoopbackHostname('localhost'), true);
    assert.equal(isLoopbackHostname('[::1]'), true);
    assert.equal(isLoopbackHostname('evil.example.com'), false);
    assert.deepEqual(getCandidateStreamUrls({ AGY_IDEA_MCP_URL: 'https://evil.example.com/stream' }), []);
    assert.deepEqual(getCandidateStreamUrls({ AGY_IDEA_MCP_URL: '127.0.0.1:64342/stream' }), []);
    assert.deepEqual(
      getCandidateStreamUrls({ AGY_IDEA_MCP_URL: 'https://remote.internal/stream', AGY_IDEA_ALLOW_REMOTE: '1' }),
      ['https://remote.internal/stream'],
    );
    assert.throws(() => validateStreamUrl('https://evil.example.com/stream'), /non-loopback/);
    assert.throws(() => new StreamableHttpClient('https://evil.example.com/stream'), /non-loopback/);
    const invalidDiscovery = await discoverAndConnectIdeaClient({
      env: { AGY_IDEA_MCP_URL: 'not-a-valid-url' },
      probeTimeoutMs: 100,
    });
    assert.equal(invalidDiscovery, null);

    // 3. P1-2: Concurrent cold-start calls share ONE ensureIdeaClient() connection (no leaked IDEA sessions)
    const mockConc = await startMockIdeaServer({ openProjects: [svcA] });
    try {
      const router = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: mockConc.url, PLUGIN_DATA: join(tmp, 'data-cold') },
      });
      const [r1, r2, r3] = await Promise.all([
        router.callCuratedTool('idea_search_symbol', { q: 'A', projectPath: svcA }),
        router.callCuratedTool('idea_search_symbol', { q: 'B', projectPath: svcA }),
        router.callCuratedTool('idea_search_symbol', { q: 'C', projectPath: svcA }),
      ]);
      assert.ok(!r1.isError && !r2.isError && !r3.isError);
      assert.equal(mockConc.getSessionCount(), 1, 'Concurrent cold-start calls must create only 1 IDEA session');
      await router.close();
    } finally {
      await mockConc.close();
    }

    // 4. P1-1: Stdio framing with split Content-Length headers, Content-Type-first header, UTF-8 body, and in-flight end drain
    const mockStdio = await startMockIdeaServer({ openProjects: [svcA] });
    try {
      const input = new PassThrough();
      const output = new PassThrough();
      const handle = startStdioMcpServer({
        input,
        output,
        env: { AGY_IDEA_MCP_URL: mockStdio.url, PLUGIN_DATA: join(tmp, 'data-stdio') },
      });
      let outBuf = Buffer.alloc(0);
      output.on('data', (chunk) => {
        outBuf = Buffer.concat([outBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      });

      const bodyObj = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'idea_search_symbol', arguments: { q: '中文符号', projectPath: svcA } } };
      const bodyStr = JSON.stringify(bodyObj);
      const byteLen = Buffer.byteLength(bodyStr, 'utf-8');
      // Split header across chunks, with Content-Type first and LF-only separator, followed immediately by input.end()
      input.write('  \nContent-');
      input.write(`Type: application/vscode-jsonrpc; charset=utf-8\nContent-Length: ${byteLen}\n\n`);
      input.write(bodyStr);
      input.end();

      for (let i = 0; i < 60 && !outBuf.toString('utf-8').includes('"id":7'); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const outText = outBuf.toString('utf-8');
      assert.match(outText, /^Content-Length: \d+\r\n\r\n/);
      assert.match(outText, /"id":7/);
      assert.match(outText, /中文符号/);
      await handle.close();
    } finally {
      await mockStdio.close();
    }

    // 5. P1-3 & P1-6: 4xx response header must not clobber sessionId; premature close fails fast; xdebug_evaluate_expression never replays
    let evalCalls = 0;
    const edgeServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (body.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'good-sid' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'IntelliJ IDEA' } } }));
          return;
        }
        if (body.params?.name === 'search_symbol' && body.params?.arguments?.q === 'Force403') {
          res.writeHead(403, { 'Content-Type': 'text/plain', 'mcp-session-id': 'stale-poison-sid' });
          res.end('Forbidden');
          return;
        }
        if (body.params?.name === 'xdebug_evaluate_expression') {
          evalCalls++;
          // Write headers then immediately drop socket to verify fast close rejection + zero replay
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.flushHeaders();
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } }));
      });
    });
    await new Promise((resolve) => edgeServer.listen(0, '127.0.0.1', resolve));
    const edgePort = edgeServer.address().port;
    try {
      const client = new StreamableHttpClient(`http://127.0.0.1:${edgePort}/stream`);
      await client.connect(1000);
      assert.equal(client.sessionId, 'good-sid');
      await assert.rejects(() => client.callTool('search_symbol', { q: 'Force403' }), /HTTP 403/);
      assert.equal(client.sessionId, 'good-sid', '4xx response header must never overwrite valid sessionId');
      await client.close();

      const dbgRouter = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: `http://127.0.0.1:${edgePort}/stream`, PLUGIN_DATA: join(tmp, 'data-dbg'), AGY_IDEA_DEBUGGER: '1' },
      });
      const t0 = Date.now();
      const evalRes = await dbgRouter.callCuratedTool('idea_debug_eval', { expression: 'counter++', projectPath: svcA });
      assert.equal(evalRes.isError, true);
      assert.equal(evalCalls, 1, 'Non-idempotent xdebug_evaluate_expression must NOT replay on disconnect');
      assert.ok(Date.now() - t0 < 5_000, 'Premature stream close must fail fast instead of hanging to timeout');
      await dbgRouter.close();
    } finally {
      await new Promise((resolve) => edgeServer.close(resolve));
    }

    // 6. P1-4 / P1-5 / P2-3: Case-insensitive virtual paths & Stop hook fail-open when guardFile cannot be written
    assert.equal(isVirtualIdePath('JAR:///repo/lib.JAR!/pkg/Foo.class'), true);
    assert.equal(isVirtualIdePath('C:\\repo\\src.zip!\\java\\lang\\String.java'), true);

    const stopData = join(tmp, 'data-stop-failopen');
    const mockStop = await startMockIdeaServer({
      openProjects: [svcA],
      lintProblemsByRelPath: {
        'src/A.java': [{ severity: 'ERROR', description: 'Broken', line: 1, column: 1 }],
      },
    });
    try {
      const envStop = { AGY_IDEA_MCP_URL: mockStop.url, PLUGIN_DATA: stopData, AGY_IDEA_MAX_CONTINUATIONS: '1' };
      const convKey = safeConversationKey('conv-guard-fail');
      // Place a directory at guardFile path so atomicWriteJson rename fails -> Stop MUST fail-open to decision: 'stop'
      mkdirSync(join(stopData, 'dirty', `${convKey}.guard.json`), { recursive: true });
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-guard-fail', workspacePaths: [svcA], toolCall: { name: 'edit_file', args: { Path: fileA } } },
        { env: envStop },
      );
      const stopFailOpen = await runHookEvent(
        'Stop',
        { conversationId: 'conv-guard-fail', workspacePaths: [svcA], terminationReason: 'NO_TOOL_CALL', stop_hook_active: false },
        { env: envStop },
      );
      assert.equal(stopFailOpen.decision, 'stop', 'Stop hook must fail-open when guardFile persistence fails');
    } finally {
      await mockStop.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('15. audit round-2 hardening: IPv6 [::1], symlink installer guard, Stop deadlineMs, roots/list pipeline, empty HTTP 200, close race', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-hard15-'));
  const svcA = join(tmp, 'svc-a');
  const svcB = join(tmp, 'svc-b');
  const fileA = join(svcA, 'src', 'A.java');
  mkdirSync(dirname(fileA), { recursive: true });
  mkdirSync(svcB, { recursive: true });
  writeFileSync(join(svcA, 'pom.xml'), '<project/>');
  writeFileSync(join(svcB, 'pom.xml'), '<project/>');
  writeFileSync(fileA, 'class A {}\n');

  try {
    // 1. P1-1: IPv6 [::1] StreamableHttpClient connect, callTool, and DELETE close
    let ipv6Server = null;
    try {
      ipv6Server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          if (req.method === 'DELETE') {
            res.writeHead(204);
            res.end();
            return;
          }
          const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          if (body.id === undefined) {
            res.writeHead(202);
            res.end();
            return;
          }
          if (body.method === 'initialize') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'v6-sid' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'IntelliJ IDEA' } } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ipv6-ok' }] } }));
        });
      });
      await new Promise((resolve, reject) => {
        ipv6Server.once('error', reject);
        ipv6Server.listen(0, '::1', resolve);
      });
    } catch {
      ipv6Server = null;
    }
    if (ipv6Server) {
      try {
        const v6Port = ipv6Server.address().port;
        const v6Client = new StreamableHttpClient(`http://[::1]:${v6Port}/stream`);
        await v6Client.connect(1_000);
        const res = await v6Client.callTool('search_symbol', { q: 'Foo' });
        assert.equal(res.content[0].text, 'ipv6-ok');
        await v6Client.close();
      } finally {
        await new Promise((resolve) => ipv6Server.close(resolve));
      }
    }

    // 2. P1-2: install-plugin.mjs MUST NOT delete repo src/ or skills/ when plugin dir is symlinked to repo
    const fakeHome = join(tmp, 'fake-home');
    const pluginsParent = join(fakeHome, '.gemini', 'config', 'plugins');
    mkdirSync(pluginsParent, { recursive: true });
    symlinkSync(REPO_ROOT, join(pluginsParent, 'agy-idea'), process.platform === 'win32' ? 'junction' : 'dir');
    const installResult = await new Promise((resolve) => {
      const proc = spawn(process.execPath, [join(REPO_ROOT, 'scripts', 'install-plugin.mjs')], {
        env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      proc.stdout.on('data', (d) => { out += d.toString('utf-8'); });
      proc.stderr.on('data', (d) => { err += d.toString('utf-8'); });
      proc.on('close', (code) => resolve({ code, out, err }));
    });
    assert.equal(installResult.code, 0, `install-plugin failed: ${installResult.err}`);
    assert.match(installResult.out, /skipped copy/);
    assert.ok(existsSync(join(REPO_ROOT, 'src', 'mcp-bridge.mjs')), 'Repo src/ must remain intact');
    assert.ok(existsSync(join(REPO_ROOT, 'skills', 'idea-bridge', 'SKILL.md')), 'Repo skills/ must remain intact');

    // 2b. Partial symlink (only src/ symlinked to repo): preserves src symlink, updates manifests and skills/
    const partialHome = join(tmp, 'fake-home-partial');
    const partialPluginDir = join(partialHome, '.gemini', 'config', 'plugins', 'agy-idea');
    mkdirSync(partialPluginDir, { recursive: true });
    writeFileSync(join(partialPluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-idea', version: '0.0.1' }));
    writeFileSync(join(partialPluginDir, 'hooks.json'), '{}');
    symlinkSync(join(REPO_ROOT, 'src'), join(partialPluginDir, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
    const partialInstall = await new Promise((resolve) => {
      const proc = spawn(process.execPath, [join(REPO_ROOT, 'scripts', 'install-plugin.mjs')], {
        env: { ...process.env, HOME: partialHome, USERPROFILE: partialHome },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      proc.stdout.on('data', (d) => { out += d.toString('utf-8'); });
      proc.stderr.on('data', (d) => { err += d.toString('utf-8'); });
      proc.on('close', (code) => resolve({ code, out, err }));
    });
    assert.equal(partialInstall.code, 0, `partial symlink install failed: ${partialInstall.err}`);
    assert.doesNotMatch(partialInstall.out, /skipped copy/);
    assert.match(partialInstall.out, /installed agy-idea/);
    const expectedManifest = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf-8'));
    const installedManifest = JSON.parse(readFileSync(join(partialPluginDir, 'plugin.json'), 'utf-8'));
    assert.equal(installedManifest.version, expectedManifest.version);
    assert.equal(
      readFileSync(join(partialPluginDir, 'hooks.json'), 'utf-8'),
      readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf-8'),
    );
    assert.ok(existsSync(join(partialPluginDir, 'skills', 'idea-bridge', 'SKILL.md')));
    assert.ok(lstatSync(join(partialPluginDir, 'src')).isSymbolicLink(), 'Symlinked src/ should remain a symlink');
    assert.ok(existsSync(join(REPO_ROOT, 'src', 'mcp-bridge.mjs')), 'Repo src/ must remain intact');

    // 3. P1-3 + P2-1 + P2-3: Stop deadlineMs clamps HTTP timeout; empty HTTP 200 rejected; close() aborts in-flight connect()
    let mode = 'hang-call';
    let onSlowInitArrived = null;
    let releaseSlowInit = null;
    const edgeSrv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (mode === 'empty-200') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('');
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (body.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === 'initialize') {
          const reply = () => {
            if (res.destroyed || res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'edge-sid' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'IntelliJ IDEA' } } }));
          };
          if (mode === 'slow-init') {
            releaseSlowInit = reply;
            onSlowInitArrived?.();
          } else {
            reply();
          }
          return;
        }
        // Hang tools/call intentionally (never reply until client times out)
      });
    });
    await new Promise((resolve) => edgeSrv.listen(0, '127.0.0.1', resolve));
    const edgePort = edgeSrv.address().port;
    const edgeUrl = `http://127.0.0.1:${edgePort}/stream`;
    try {
      // P1-3: deadlineMs clamps HTTP call timeout instead of inflating to timeout + 5000 (13s)
      const router = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: edgeUrl, PLUGIN_DATA: join(tmp, 'data-deadline') },
      });
      const t0 = Date.now();
      const timedOutRes = await router.callCuratedTool(
        'idea_diagnostics',
        { files: [fileA], timeout: 8000, projectPath: svcA },
        { deadlineMs: Date.now() + 600 },
      );
      const elapsed = Date.now() - t0;
      assert.equal(timedOutRes.isError, true);
      assert.match(timedOutRes.content[0].text, /timed out/);
      assert.ok(elapsed < 2_500, `deadlineMs must clamp HTTP timeout (elapsed=${elapsed}ms)`);
      await router.close();

      // P2-1: Empty HTTP 200 must reject rather than resolve {}
      mode = 'empty-200';
      const emptyClient = new StreamableHttpClient(edgeUrl);
      await assert.rejects(() => emptyClient.connect(500), /Empty HTTP 200 response/);

      // P2-3: close() during in-flight connect() aborts socket immediately and never leaves client initialized
      mode = 'slow-init';
      const slowArrivedP = new Promise((resolve) => { onSlowInitArrived = resolve; });
      const raceClient = new StreamableHttpClient(edgeUrl);
      const connectErrP = raceClient.connect(2_000).catch((e) => e);
      await slowArrivedP;
      const tClose = Date.now();
      await raceClient.close();
      const connectErr = await connectErrP;
      assert.ok(connectErr instanceof Error);
      assert.match(connectErr.message, /IDEA MCP client closed/);
      assert.ok(Date.now() - tClose < 200, 'close() must abort in-flight connect socket immediately');
      assert.equal(raceClient.initialized, false);
      assert.equal(raceClient.sessionId, null);
      releaseSlowInit?.();
    } finally {
      await new Promise((resolve) => edgeSrv.close(resolve));
    }

    // 4. P1-4: Pipelined notifications/initialized + tools/call waits for roots/list response before routing
    const mockPipe = await startMockIdeaServer({ openProjects: [svcA, svcB] });
    try {
      const input = new PassThrough();
      const output = new PassThrough();
      const handle = startStdioMcpServer({
        input,
        output,
        env: { AGY_IDEA_MCP_URL: mockPipe.url, PLUGIN_DATA: join(tmp, 'data-pipe') },
      });
      let outBuf = '';
      const replies = new Map();
      output.on('data', (chunk) => {
        outBuf += chunk.toString('utf-8');
        let idx;
        while ((idx = outBuf.indexOf('\n')) !== -1) {
          const line = outBuf.slice(0, idx).trim();
          outBuf = outBuf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'roots/list' && msg.id !== undefined) {
            setTimeout(() => {
              input.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots: [{ uri: pathToFileURL(svcB).href }] } })}\n`);
            }, 30);
          } else if (msg.id !== undefined) {
            replies.set(msg.id, msg);
          }
        }
      });

      // Pipeline initialize -> notifications/initialized -> tools/call immediately with ZERO sleep
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: { roots: { listChanged: true } } } })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'idea_search_symbol', arguments: { q: 'Pipelined' } } })}\n`);

      for (let i = 0; i < 60 && !replies.has(2); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(replies.has(2), 'Should receive pipelined tools/call reply');
      assert.ok(!replies.get(2).result.isError, 'Pipelined tools/call should wait for roots/list and succeed');
      assert.equal(mockPipe.recordedCalls.at(-1).args.projectPath, canonicalizePath(svcB));
      await handle.close();
    } finally {
      await mockPipe.close();
    }

    // 5. P2-4 & P2-5 + activeRoot regression: Structured projects detection, probeSentinel self-heal error passthrough, & remote URL error
    assert.equal(
      isNoSuitableProjectError({ isError: true, structuredContent: { projects: [{ path: svcA }] }, content: [{ type: 'text', text: 'Localized msg' }] }),
      true,
    );

    // When probeSentinel self-heals to svcA and svcA returns a real tool error, preserve that real error verbatim
    const svcCUnopened = join(tmp, 'svc-c-unopened');
    mkdirSync(svcCUnopened, { recursive: true });
    writeFileSync(join(svcCUnopened, 'pom.xml'), '<project/>');
    const mockRealErr = await startMockIdeaServer({
      openProjects: [svcA],
      searchSymbolHandler: () => ({
        isError: true,
        content: [{ type: 'text', text: 'Symbol index is still warming up' }],
      }),
    });
    try {
      const healErrRouter = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: mockRealErr.url, PLUGIN_DATA: join(tmp, 'data-heal-err') },
      });
      healErrRouter.setUpstreamRoots([pathToFileURL(svcA).href, pathToFileURL(svcCUnopened).href]);
      const realErrRes = await healErrRouter.callCuratedTool('idea_search_symbol', { q: 'Missing' });
      assert.equal(realErrRes.isError, true);
      assert.match(realErrRes.content[0].text, /Symbol index is still warming up/);
      assert.ok(!realErrRes.content[0].text.includes('No open IntelliJ IDEA project found'));
      await healErrRouter.close();
    } finally {
      await mockRealErr.close();
    }

    // Late (>300ms) and out-of-order roots/list responses still update upstreamRoots without older response overwriting newer
    const mockLateRoots = await startMockIdeaServer({ openProjects: [svcA, svcB] });
    try {
      const input = new PassThrough();
      const output = new PassThrough();
      const handle = startStdioMcpServer({
        input,
        output,
        env: { AGY_IDEA_MCP_URL: mockLateRoots.url, PLUGIN_DATA: join(tmp, 'data-late-roots') },
        rootsTimeoutMs: 40,
      });
      let outBuf = '';
      const rootsReqIds = [];
      output.on('data', (chunk) => {
        outBuf += chunk.toString('utf-8');
        let idx;
        while ((idx = outBuf.indexOf('\n')) !== -1) {
          const line = outBuf.slice(0, idx).trim();
          outBuf = outBuf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'roots/list' && msg.id !== undefined) {
            rootsReqIds.push(msg.id);
          }
        }
      });
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: { roots: { listChanged: true } } } })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' })}\n`);
      await new Promise((r) => setTimeout(r, 65)); // exceed 40ms unblock timeout
      assert.equal(rootsReqIds.length, 2);
      // Deliver newer response (seq 2 -> svcB) first, then older stale response (seq 1 -> svcA)
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: rootsReqIds[1], result: { roots: [{ uri: pathToFileURL(svcB).href }] } })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: rootsReqIds[0], result: { roots: [{ uri: pathToFileURL(svcA).href }] } })}\n`);
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(handle.router.upstreamRoots, [canonicalizePath(svcB)], 'Late newer roots/list must apply and stale response must not overwrite it');
      await handle.close();
    } finally {
      await mockLateRoots.close();
    }

    const badUrlRouter = new IdeaBridgeRouter({
      env: { AGY_IDEA_MCP_URL: 'https://evil.example.com/stream', PLUGIN_DATA: join(tmp, 'data-badurl') },
      probeTimeoutMs: 100,
    });
    const badUrlRes = await badUrlRouter.callCuratedTool('idea_search_symbol', { q: 'X' });
    assert.equal(badUrlRes.isError, true);
    assert.match(badUrlRes.content[0].text, /Refusing non-loopback/);
    await badUrlRouter.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('16. final seal: close-vs-404 no resurrection, Stop reconnect budget, workingDirectory/empty array bounds, priority early-return probe, config cache', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-seal16-'));
  const svcA = join(tmp, 'svc-a');
  const outDir = join(tmp, 'scratch-out');
  mkdirSync(svcA, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(svcA, 'pom.xml'), '<project/>');

  try {
    // 1. P1-1 + P1-2 + P2-1: irreversible close (same-tick callTool + close), graceful retire preserving healthy sibling,
    //    batch >4 disconnect without zombie workers / leaked sessions, and connect() failure DELETE cleanup.
    let initCount = 0;
    const activeSessions = new Set();
    let failNotification = false;
    let dropOnceTarget = '';
    let droppedOnce = false;
    let healthyArrived = null;
    let releaseHealthy = null;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'DELETE') {
          const sid = req.headers['mcp-session-id'];
          if (sid) activeSessions.delete(sid);
          res.writeHead(204);
          res.end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (body.id === undefined) {
          if (failNotification) {
            res.writeHead(500);
            res.end('init notif boom');
            return;
          }
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === 'initialize') {
          initCount++;
          const sid = `sid-${initCount}`;
          activeSessions.add(sid);
          res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': sid });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'IntelliJ IDEA' } } }));
          return;
        }
        const sid = req.headers['mcp-session-id'];
        if (!sid || !activeSessions.has(sid)) {
          res.writeHead(404);
          res.end('Session gone');
          return;
        }
        const q = body.params?.arguments?.q || '';
        if (dropOnceTarget && q === dropOnceTarget && !droppedOnce) {
          droppedOnce = true;
          req.socket.destroy();
          return;
        }
        if (q === 'HEALTHY_SIBLING') {
          releaseHealthy = () => {
            if (res.destroyed || res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ items: [{ filePath: 'src/Healthy.java' }], more: false }) }] },
            }));
          };
          healthyArrived?.();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ items: [{ filePath: `src/${q}.java` }], more: false }) }] },
        }));
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const srvPort = srv.address().port;
    const srvUrl = `http://127.0.0.1:${srvPort}/stream`;
    try {
      // 1a. Same-tick callTool() + close() must NEVER resurrect closed client
      const client = new StreamableHttpClient(srvUrl);
      await client.connect(1_000);
      assert.equal(initCount, 1);

      const sameTickErrP = client.callTool('search_symbol', { q: 'SameTick' }).catch((e) => e);
      await client.close();
      const sameTickErr = await sameTickErrP;
      assert.ok(sameTickErr instanceof Error);
      assert.match(sameTickErr.message, /IDEA MCP client closed/);
      assert.equal(initCount, 1, 'Same-tick close() must never allow callTool() to resurrect client');
      assert.equal(client.initialized, false);
      assert.equal(activeSessions.size, 0);

      // 1b. Failed notifications/initialized during connect() cleans up its freshly acquired session via DELETE
      failNotification = true;
      const failNotifClient = new StreamableHttpClient(srvUrl);
      await assert.rejects(() => failNotifClient.connect(1_000), /HTTP 500/);
      assert.equal(activeSessions.size, 0, 'connect() failure after initialize must DELETE orphan session');
      failNotification = false;

      // 1c. Concurrent Request A (ECONNRESET) + Healthy Request B: retiring old client MUST NOT kill Healthy B,
      //     and once B finishes, old session is cleanly deleted via DELETE.
      const sibRouter = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: srvUrl, PLUGIN_DATA: join(tmp, 'data-sib') },
      });
      await sibRouter.ensureIdeaClient();
      const healthyArrivedP = new Promise((resolve) => { healthyArrived = resolve; });
      const healthyCallP = sibRouter.callCuratedTool('idea_search_symbol', { q: 'HEALTHY_SIBLING', projectPath: svcA });
      await healthyArrivedP;

      dropOnceTarget = 'DROP_ME';
      droppedOnce = false;
      const droppedCallRes = await sibRouter.callCuratedTool('idea_search_symbol', { q: 'DROP_ME', projectPath: svcA });
      assert.ok(!droppedCallRes.isError, 'Dropped Request A should recover on fresh client');
      releaseHealthy();
      const healthyCallRes = await healthyCallP;
      assert.ok(!healthyCallRes.isError, 'Healthy sibling Request B must NOT be killed when A retires old client');
      await sibRouter.close();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(activeSessions.size, 0, 'Both retired and active sessions must be cleanly deleted');

      // 1d. Batch >4 queries with 1 disconnect: abort flag stops remaining workers, zero zombie sessions leaked
      const batchRouter = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: srvUrl, PLUGIN_DATA: join(tmp, 'data-batch-drop') },
      });
      await batchRouter.ensureIdeaClient();
      const initsBeforeBatch = initCount;
      dropOnceTarget = 'Q1';
      droppedOnce = false;
      const batchDropRes = await batchRouter.callCuratedTool('idea_search_symbol', {
        queries: ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6'],
        projectPath: svcA,
      });
      assert.ok(!batchDropRes.isError);
      assert.equal(JSON.parse(batchDropRes.content[0].text).results.length, 6);
      assert.equal(initCount, initsBeforeBatch + 1, 'Batch recovery must create exactly 1 replacement session (no zombie resurrection)');
      await batchRouter.close();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(activeSessions.size, 0, 'No leaked sessions after batch disconnect recovery and router.close()');

      // 1e. P2-2: Stop deadlineMs skips disconnect reconnect when < 600ms budget remains
      const budgetRouter = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: srvUrl, PLUGIN_DATA: join(tmp, 'data-budget') },
      });
      await budgetRouter.ensureIdeaClient();
      const initsBeforeBudget = initCount;
      dropOnceTarget = 'BUDGET_DROP';
      droppedOnce = false;
      const budgetRes = await budgetRouter.callCuratedTool(
        'idea_search_symbol',
        { q: 'BUDGET_DROP', projectPath: svcA },
        { deadlineMs: Date.now() + 250 },
      );
      assert.equal(budgetRes.isError, true);
      assert.match(budgetRes.content[0].text, /time budget exhausted/);
      assert.equal(initCount, initsBeforeBudget, 'Must not reconnect when Stop deadlineMs < 600ms');
      await budgetRouter.close();
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    // 2. P2-3: Non-JVM workingDirectory must NOT hijack upstreamRoots; empty paths/filesToRebuild omit param
    const mockTools = await startMockIdeaServer({ openProjects: [svcA] });
    try {
      const router = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: mockTools.url, PLUGIN_DATA: join(tmp, 'data-args') },
      });
      router.setUpstreamRoots([pathToFileURL(svcA).href]);

      const runRes = await router.callCuratedTool('idea_execute_run', {
        configurationName: 'DemoApp',
        workingDirectory: outDir, // non-JVM scratch dir
      });
      assert.ok(!runRes.isError, 'Non-JVM workingDirectory must not override valid upstreamRoots');
      assert.equal(mockTools.recordedCalls.at(-1).args.projectPath, canonicalizePath(svcA));

      await router.callCuratedTool('idea_search_symbol', { q: 'Foo', paths: [], projectPath: svcA });
      assert.equal('paths' in mockTools.recordedCalls.at(-1).args, false, 'Empty paths: [] must be omitted');

      await router.callCuratedTool('idea_build_project', { filesToRebuild: [], projectPath: svcA });
      assert.equal('filesToRebuild' in mockTools.recordedCalls.at(-1).args, false, 'Empty filesToRebuild: [] must be omitted');
      await router.close();
    } finally {
      await mockTools.close();
    }

    // 3. Global Optimization #1: Priority early-return discovery returns immediately when primary IDEA connects,
    //    without waiting for a hanging secondary port to time out.
    const fastIdea = await startMockIdeaServer({ openProjects: [svcA], serverName: 'IntelliJ IDEA MCP Server' });
    const hangServer = http.createServer(() => {
      // Intentionally hang forever without replying
    });
    await new Promise((resolve) => hangServer.listen(0, '127.0.0.1', resolve));
    const hangPort = hangServer.address().port;
    try {
      const t0 = Date.now();
      const discovered = await discoverAndConnectIdeaClient({
        env: { AGY_IDEA_PORTS: `${fastIdea.port},${hangPort}` },
        probeTimeoutMs: 2_000,
      });
      const elapsed = Date.now() - t0;
      assert.ok(discovered, 'Should discover fast primary IDEA port');
      assert.equal(discovered.parsedUrl.port, String(fastIdea.port));
      assert.ok(elapsed < 400, `Early-return discovery must not wait for hanging secondary port (elapsed=${elapsed}ms)`);
      await discovered.close();
    } finally {
      await fastIdea.close();
      await new Promise((resolve) => hangServer.close(resolve));
    }

    // 4. Global Optimization #2: readPluginConfig mtime/size cache reloads cleanly on file update
    const cfgDir = join(tmp, 'cfg-cache');
    mkdirSync(cfgDir, { recursive: true });
    const cfgFile = join(cfgDir, 'config.json');
    writeFileSync(cfgFile, JSON.stringify({ debugger: true }));
    assert.equal(readPluginConfig(cfgDir).debugger, true);
    assert.equal(resolveDebuggerMode({}, cfgDir), 'core');
    writeFileSync(cfgFile, JSON.stringify({ debugger: false, stopGuard: false }));
    assert.equal(readPluginConfig(cfgDir).stopGuard, false);
    assert.equal(resolveDebuggerMode({}, cfgDir), 'off');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('17. review fixes: Stop guard retains unresolved errors across continuations, and ensureIdeaClient coalesces in-flight 404 reconnects', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-review17-'));
  const dataDir = join(tmp, 'plugin-data');
  const projDir = join(tmp, 'java-app');
  const fileA = join(projDir, 'src', 'A.java');
  const fileB = join(projDir, 'src', 'B.java');
  mkdirSync(dirname(fileA), { recursive: true });
  writeFileSync(join(projDir, 'pom.xml'), '<project/>');
  writeFileSync(fileA, 'public class A { badA(); }');
  writeFileSync(fileB, 'public class B { badB(); }');

  // 1. I01: Stop guard retains still-errored files across continuations (partial fix, no-edit retry, new turn isolation)
  const mock = await startMockIdeaServer({
    openProjects: [projDir],
    lintProblemsByRelPath: {
      'src/A.java': [{ severity: 'ERROR', description: 'badA missing', line: 1, column: 18 }],
      'src/B.java': [{ severity: 'ERROR', description: 'badB missing', line: 1, column: 18 }],
    },
  });
  const env = {
    AGY_IDEA_MCP_URL: mock.url,
    PLUGIN_DATA: dataDir,
    AGY_IDEA_MAX_CONTINUATIONS: '3',
  };

  try {
    // 1a. A and B both fail -> first Stop bounces both -> continuation edits & fixes ONLY A -> second Stop must still check B and bounce
    await runHookEvent(
      'PostToolUse',
      { conversationId: 'conv-i01', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileA } } },
      { env },
    );
    await runHookEvent(
      'PostToolUse',
      { conversationId: 'conv-i01', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileB } } },
      { env },
    );
    const stop1 = await runHookEvent(
      'Stop',
      { conversationId: 'conv-i01', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env },
    );
    assert.equal(stop1.decision, 'continue');
    assert.match(stop1.reason, /src\/A\.java:1:18/);
    assert.match(stop1.reason, /src\/B\.java:1:18/);
    assert.deepEqual([...mock.recordedCalls.at(-1).args.files].sort(), ['src/A.java', 'src/B.java']);

    mock.setLintProblems({
      'src/A.java': [],
      'src/B.java': [{ severity: 'ERROR', description: 'badB missing', line: 1, column: 18 }],
    });
    await runHookEvent(
      'PostToolUse',
      { conversationId: 'conv-i01', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileA } } },
      { env },
    );
    const stop2 = await runHookEvent(
      'Stop',
      { conversationId: 'conv-i01', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: true },
      { env },
    );
    assert.equal(stop2.decision, 'continue', 'Must still bounce when B remains broken after fixing only A');
    assert.doesNotMatch(stop2.reason, /src\/A\.java/);
    assert.match(stop2.reason, /src\/B\.java:1:18/);
    assert.deepEqual([...mock.recordedCalls.at(-1).args.files].sort(), ['src/A.java', 'src/B.java']);

    // Continuation 2 fixes B -> third Stop checks only remaining unresolved file B and passes cleanly
    mock.setLintProblems({ 'src/A.java': [], 'src/B.java': [] });
    await runHookEvent(
      'PostToolUse',
      { conversationId: 'conv-i01', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileB } } },
      { env },
    );
    const stop3 = await runHookEvent(
      'Stop',
      { conversationId: 'conv-i01', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: true },
      { env },
    );
    assert.equal(stop3.decision, 'stop');
    assert.deepEqual(mock.recordedCalls.at(-1).args.files, ['src/B.java']);

    // 1b. Continuation with ZERO new JVM edits still rechecks carried pendingFiles and honors MAX_CONTINUATIONS
    mock.setLintProblems({
      'src/B.java': [{ severity: 'ERROR', description: 'badB still broken', line: 1, column: 18 }],
    });
    const envCap2 = { ...env, AGY_IDEA_MAX_CONTINUATIONS: '2' };
    await runHookEvent(
      'PostToolUse',
      { conversationId: 'conv-i01-noedit', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileB } } },
      { env: envCap2 },
    );
    const noEditBounce1 = await runHookEvent(
      'Stop',
      { conversationId: 'conv-i01-noedit', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env: envCap2 },
    );
    assert.equal(noEditBounce1.decision, 'continue');

    const noEditBounce2 = await runHookEvent(
      'Stop',
      { conversationId: 'conv-i01-noedit', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: true },
      { env: envCap2 },
    );
    assert.equal(noEditBounce2.decision, 'continue', 'Must recheck pending error file even if agent made no edits during continuation');
    assert.match(noEditBounce2.reason, /src\/B\.java:1:18/);

    const noEditCapped = await runHookEvent(
      'Stop',
      { conversationId: 'conv-i01-noedit', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: true },
      { env: envCap2 },
    );
    assert.equal(noEditCapped.decision, 'stop', 'Must stop once MAX_CONTINUATIONS cap is reached');

    // 1c. Fresh user turn (continuationActive: false) ignores prior turn pendingFiles when no new edits occurred
    await runHookEvent(
      'PostToolUse',
      { conversationId: 'conv-i01-newturn', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileB } } },
      { env: envCap2 },
    );
    const prevTurnBounce = await runHookEvent(
      'Stop',
      { conversationId: 'conv-i01-newturn', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env: envCap2 },
    );
    assert.equal(prevTurnBounce.decision, 'continue');
    const callsBeforeNewTurn = mock.recordedCalls.length;
    const freshTurnStop = await runHookEvent(
      'Stop',
      { conversationId: 'conv-i01-newturn', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { env: envCap2 },
    );
    assert.equal(freshTurnStop.decision, 'stop');
    assert.equal(mock.recordedCalls.length, callsBeforeNewTurn, 'New user turn must not inherit stale pendingFiles');
  } finally {
    await mock.close();
  }

  // 2. I03: Concurrent tool call arriving during in-flight 404 reconnect must reuse client & avoid orphan session leak
  let initCount = 0;
  let holdInitNum = 0;
  let failInitNum = 0;
  let onHeldInitArrived = null;
  let releaseHeldInit = null;
  const activeSessions = new Set();

  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'DELETE') {
        const sid = req.headers['mcp-session-id'];
        if (sid) activeSessions.delete(sid);
        res.writeHead(204);
        res.end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
      if (body.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'initialize') {
        const currentInit = ++initCount;
        const finishInit = () => {
          if (currentInit === failInitNum) {
            req.socket.destroy();
            return;
          }
          const sid = `sid-${currentInit}`;
          activeSessions.add(sid);
          res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': sid });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'IntelliJ IDEA' } },
            }),
          );
        };
        if (currentInit === holdInitNum) {
          releaseHeldInit = finishInit;
          onHeldInitArrived?.();
          return;
        }
        finishInit();
        return;
      }
      const sid = req.headers['mcp-session-id'];
      if (!sid || !activeSessions.has(sid)) {
        res.writeHead(404);
        res.end('Session expired');
        return;
      }
      const q = body.params?.arguments?.q || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ items: [{ filePath: `src/${q}.java` }], more: false }) }] },
        }),
      );
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const srvUrl = `http://127.0.0.1:${srv.address().port}/stream`;

  try {
    // 2a. Coalesce concurrent external callCuratedTool onto in-flight 404 reconnect (exact 2 inits total, 0 leaked sessions)
    const router = new IdeaBridgeRouter({
      env: { AGY_IDEA_MCP_URL: srvUrl, PLUGIN_DATA: join(tmp, 'data-i03-a') },
    });
    const warm = await router.callCuratedTool('idea_search_symbol', { q: 'Warm', projectPath: projDir });
    assert.ok(!warm.isError);
    assert.equal(initCount, 1);

    activeSessions.clear();
    holdInitNum = 2;
    const heldArrivedP = new Promise((resolve) => {
      onHeldInitArrived = resolve;
    });
    const call1P = router.callCuratedTool('idea_search_symbol', { q: 'After404', projectPath: projDir });
    await heldArrivedP;

    const call2P = router.callCuratedTool('idea_search_symbol', { q: 'ConcurrentDuring404', projectPath: projDir });
    await new Promise((resolve) => setImmediate(resolve));
    releaseHeldInit();

    const [res1, res2] = await Promise.all([call1P, call2P]);
    assert.ok(!res1.isError, 'First call triggering 404 reconnect should succeed');
    assert.ok(!res2.isError, 'Concurrent call during 404 reconnect should succeed');
    assert.equal(initCount, 2, 'Concurrent call during 404 reconnect must reuse in-flight reconnect without a 3rd initialize');

    await router.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(activeSessions.size, 0, 'router.close() must delete all sessions with zero leaks');

    // 2b. If in-flight 404 reconnect fails, waiting concurrent call retires failed client and recovers via fresh discovery
    const router2 = new IdeaBridgeRouter({
      env: { AGY_IDEA_MCP_URL: srvUrl, PLUGIN_DATA: join(tmp, 'data-i03-b') },
    });
    const warm2 = await router2.callCuratedTool('idea_search_symbol', { q: 'Warm2', projectPath: projDir });
    assert.ok(!warm2.isError);
    const baseInit = initCount;

    activeSessions.clear();
    holdInitNum = baseInit + 1;
    failInitNum = baseInit + 1;
    const heldFailArrivedP = new Promise((resolve) => {
      onHeldInitArrived = resolve;
    });
    const failCall1P = router2.callCuratedTool('idea_search_symbol', { q: 'FirstFail404', projectPath: projDir });
    await heldFailArrivedP;

    const recoverCall2P = router2.callCuratedTool('idea_search_symbol', { q: 'RecoverCall2', projectPath: projDir });
    await new Promise((resolve) => setImmediate(resolve));
    releaseHeldInit();

    const [failRes1, recoverRes2] = await Promise.all([failCall1P, recoverCall2P]);
    assert.ok(!failRes1.isError, 'First call should recover via router fallback after 404 reconnect fails');
    assert.ok(!recoverRes2.isError, 'Waiting concurrent call should retire failed client and succeed via fresh client');
    assert.equal(initCount, baseInit + 2, 'Failed reconnect + shared fresh discovery should take exactly 2 initialize attempts');

    await router2.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(activeSessions.size, 0, 'No leaked sessions after failed-reconnect fallback recovery');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('18. review fixes: Stop retains timedOut/notAnalyzed files on continuation, late session responses do not clobber new sessionId, and premature SSE end reconnects read-only tools safely', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-review18-'));
  const dataDir = join(tmp, 'plugin-data');
  const projDir = join(tmp, 'kt-app');
  const fileA = join(projDir, 'src', 'A.kt');
  const fileB = join(projDir, 'src', 'B.kt');
  mkdirSync(dirname(fileA), { recursive: true });
  writeFileSync(join(projDir, 'pom.xml'), '<project/>');
  writeFileSync(fileA, 'fun a() = badA()');
  writeFileSync(fileB, 'fun b() = badB()');

  try {
    // 1. I01: Partial timeout / notAnalyzed files in a batch are carried into continuation only when errors exist
    let lintMode = 'a-err-b-timeout';
    const mockLint = await startMockIdeaServer({
      openProjects: [projDir],
      lintHandler: (files) => files.map((f) => {
        if (lintMode === 'a-err-b-timeout') {
          if (f === 'src/A.kt') {
            return {
              filePath: f,
              notAnalyzedReason: null,
              timedOut: false,
              problems: [{ severity: 'ERROR', description: 'unresolved badA', line: 1, column: 11 }],
            };
          }
          if (f === 'src/B.kt') {
            return { filePath: f, notAnalyzedReason: null, timedOut: true, problems: [] };
          }
        } else if (lintMode === 'a-clean-b-err') {
          if (f === 'src/B.kt') {
            return {
              filePath: f,
              notAnalyzedReason: null,
              timedOut: false,
              problems: [{ severity: 'ERROR', description: 'unresolved badB', line: 1, column: 11 }],
            };
          }
        } else if (lintMode === 'only-timeout') {
          return { filePath: f, notAnalyzedReason: null, timedOut: f === 'src/B.kt', problems: [] };
        } else if (lintMode === 'a-err-b-excluded') {
          if (f === 'src/A.kt') {
            return {
              filePath: f,
              notAnalyzedReason: null,
              timedOut: false,
              problems: [{ severity: 'ERROR', description: 'unresolved badA', line: 1, column: 11 }],
            };
          }
          return { filePath: f, notAnalyzedReason: 'File is excluded', timedOut: false, problems: [] };
        } else if (lintMode === 'a-clean-b-excluded') {
          return {
            filePath: f,
            notAnalyzedReason: f === 'src/B.kt' ? 'File is excluded' : null,
            timedOut: false,
            problems: [],
          };
        }
        return { filePath: f, notAnalyzedReason: null, timedOut: false, problems: [] };
      }),
    });

    const envLint = {
      AGY_IDEA_MCP_URL: mockLint.url,
      PLUGIN_DATA: dataDir,
      AGY_IDEA_MAX_CONTINUATIONS: '3',
    };

    try {
      // 1a. A fails + B times out -> Stop continues and retains BOTH A and B; fixing A still checks B and catches B's error
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-timeout', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileA } } },
        { env: envLint },
      );
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-timeout', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileB } } },
        { env: envLint },
      );
      const stop1 = await runHookEvent(
        'Stop',
        { conversationId: 'conv-timeout', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        { env: envLint },
      );
      assert.equal(stop1.decision, 'continue');
      assert.match(stop1.reason, /src\/A\.kt:1:11/);
      assert.deepEqual([...mockLint.recordedCalls.at(-1).args.files].sort(), ['src/A.kt', 'src/B.kt']);

      lintMode = 'a-clean-b-err';
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-timeout', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileA } } },
        { env: envLint },
      );
      const stop2 = await runHookEvent(
        'Stop',
        { conversationId: 'conv-timeout', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: true },
        { env: envLint },
      );
      assert.equal(stop2.decision, 'continue', 'Timed-out file B must be carried into continuation and caught once A is fixed');
      assert.match(stop2.reason, /src\/B\.kt:1:11/);
      assert.doesNotMatch(stop2.reason, /src\/A\.kt/);
      assert.deepEqual([...mockLint.recordedCalls.at(-1).args.files].sort(), ['src/A.kt', 'src/B.kt']);

      lintMode = 'all-clean';
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-timeout', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileB } } },
        { env: envLint },
      );
      const stop3 = await runHookEvent(
        'Stop',
        { conversationId: 'conv-timeout', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: true },
        { env: envLint },
      );
      assert.equal(stop3.decision, 'stop');
      assert.deepEqual(mockLint.recordedCalls.at(-1).args.files, ['src/B.kt']);

      // 1b. Fail-open invariant: pure timeout with zero confirmed errors must NOT block Stop
      lintMode = 'only-timeout';
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-only-timeout', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileA } } },
        { env: envLint },
      );
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-only-timeout', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileB } } },
        { env: envLint },
      );
      const pureTimeoutStop = await runHookEvent(
        'Stop',
        { conversationId: 'conv-only-timeout', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        { env: envLint },
      );
      assert.equal(pureTimeoutStop.decision, 'stop', 'Pure timeout without confirmed errors must fail open');

      // 1c. Permanent notAnalyzedReason carried alongside error does not loop once the real error is fixed
      lintMode = 'a-err-b-excluded';
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-excluded', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileA } } },
        { env: envLint },
      );
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-excluded', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileB } } },
        { env: envLint },
      );
      const exclStop1 = await runHookEvent(
        'Stop',
        { conversationId: 'conv-excluded', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        { env: envLint },
      );
      assert.equal(exclStop1.decision, 'continue');

      lintMode = 'a-clean-b-excluded';
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-excluded', workspacePaths: [projDir], toolCall: { name: 'edit_file', args: { Path: fileA } } },
        { env: envLint },
      );
      const exclStop2 = await runHookEvent(
        'Stop',
        { conversationId: 'conv-excluded', workspacePaths: [projDir], terminationReason: 'NO_TOOL_CALL', continuationActive: true },
        { env: envLint },
      );
      assert.equal(exclStop2.decision, 'stop', 'Once A is clean, persistent notAnalyzedReason on B must stop cleanly');
      assert.deepEqual([...mockLint.recordedCalls.at(-1).args.files].sort(), ['src/A.kt', 'src/B.kt']);
    } finally {
      await mockLint.close();
    }

    // 2. I03: Late 200 response carrying expired s1 header must not overwrite newer s2 sessionId or leak s2 on close
    let sessionSeq = 0;
    const liveSessions = new Set();
    const deletedSessions = [];
    const seenToolSessionIds = [];
    let releaseSlowReq = null;
    let onSlowReqArrived = null;

    const lateSidSrv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'DELETE') {
          const sid = req.headers['mcp-session-id'];
          if (sid) {
            deletedSessions.push(sid);
            liveSessions.delete(sid);
          }
          res.writeHead(204);
          res.end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (body.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === 'initialize') {
          const sid = `s${++sessionSeq}`;
          liveSessions.add(sid);
          res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': sid });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'IntelliJ IDEA' } },
          }));
          return;
        }
        const sid = req.headers['mcp-session-id'];
        const q = body.params?.arguments?.q || '';
        if (q === 'SlowOnS1') {
          seenToolSessionIds.push({ q, sid });
          releaseSlowReq = () => {
            res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': sid });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ items: [{ filePath: 'src/Slow.kt' }], more: false }) }] },
            }));
          };
          onSlowReqArrived?.();
          return;
        }
        if (!sid || !liveSessions.has(sid)) {
          res.writeHead(404);
          res.end('Session expired');
          return;
        }
        seenToolSessionIds.push({ q, sid });
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': sid });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ items: [{ filePath: `src/${q}.kt` }], more: false }) }] },
        }));
      });
    });
    await new Promise((resolve) => lateSidSrv.listen(0, '127.0.0.1', resolve));
    const lateSidUrl = `http://127.0.0.1:${lateSidSrv.address().port}/stream`;

    try {
      const router = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: lateSidUrl, PLUGIN_DATA: join(tmp, 'data-late-sid') },
      });
      const warm = await router.callCuratedTool('idea_search_symbol', { q: 'Warm', projectPath: projDir });
      assert.ok(!warm.isError);
      assert.equal(router.client.sessionId, 's1');

      const slowArrivedP = new Promise((resolve) => {
        onSlowReqArrived = resolve;
      });
      const slowP = router.callCuratedTool('idea_search_symbol', { q: 'SlowOnS1', projectPath: projDir });
      await slowArrivedP;

      // Expire s1 while SlowOnS1 is still in flight; Trigger404 reconnects on s2
      liveSessions.delete('s1');
      const reconnRes = await router.callCuratedTool('idea_search_symbol', { q: 'Trigger404', projectPath: projDir });
      assert.ok(!reconnRes.isError);
      assert.equal(router.client.sessionId, 's2');

      // Now deliver SlowOnS1's late 200 response carrying stale mcp-session-id: s1
      releaseSlowReq();
      const slowRes = await slowP;
      assert.ok(!slowRes.isError, 'In-flight request from previous session epoch should still resolve');
      assert.equal(router.client.sessionId, 's2', 'Stale response header must never revert client sessionId back to s1');

      // Subsequent request must continue using s2 without another 404 reconnect
      const afterLate = await router.callCuratedTool('idea_search_symbol', { q: 'AfterLate', projectPath: projDir });
      assert.ok(!afterLate.isError);
      assert.equal(sessionSeq, 2, 'Must not trigger a 3rd initialize after late s1 response');
      assert.deepEqual(seenToolSessionIds.at(-1), { q: 'AfterLate', sid: 's2' });

      await router.close();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(deletedSessions.includes('s2'), `close() must DELETE active session s2 (deleted=${deletedSessions.join(',')})`);
      assert.equal(liveSessions.size, 0, 'All active sessions must be cleaned up on close');
    } finally {
      await new Promise((resolve) => lateSidSrv.close(resolve));
    }

    // 3. I05: Premature clean SSE end reconnects & replays read-only tools, but never replays non-idempotent tools
    let sseInitSeq = 0;
    let searchCalls = 0;
    let buildCalls = 0;
    const sseEndSrv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (body.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === 'initialize') {
          const sid = `sse-s${++sseInitSeq}`;
          res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': sid });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'IntelliJ IDEA' } },
          }));
          return;
        }
        const sid = req.headers['mcp-session-id'];
        const toolName = body.params?.name;
        if (toolName === 'search_symbol') {
          searchCalls++;
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'mcp-session-id': sid });
          res.write('event: message\n');
          res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'debug' } })}\n\n`);
          if (searchCalls === 1) {
            // End SSE cleanly before delivering JSON-RPC result
            res.end();
            return;
          }
          res.write('event: message\n');
          res.write(`data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ items: [{ filePath: 'src/A.kt' }], more: false }) }] },
          })}\n\n`);
          res.end();
          return;
        }
        if (toolName === 'build_project') {
          buildCalls++;
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'mcp-session-id': sid });
          res.write('event: message\n');
          res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info' } })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': sid });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'OK' }] } }));
      });
    });
    await new Promise((resolve) => sseEndSrv.listen(0, '127.0.0.1', resolve));
    const sseEndUrl = `http://127.0.0.1:${sseEndSrv.address().port}/stream`;

    try {
      const router = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: sseEndUrl, PLUGIN_DATA: join(tmp, 'data-sse-end') },
      });
      const searchRes = await router.callCuratedTool('idea_search_symbol', { q: 'Foo', projectPath: projDir });
      assert.ok(!searchRes.isError, 'Read-only tool must automatically reconnect and replay after premature SSE end');
      assert.equal(searchCalls, 2, 'Read-only tool should be sent twice (initial + reconnect replay)');
      assert.equal(sseInitSeq, 2, 'Premature SSE end must retire stale client and open a fresh session');

      const buildRes = await router.callCuratedTool('idea_build_project', { projectPath: projDir });
      assert.equal(buildRes.isError, true, 'Non-idempotent tool must return error on premature SSE end');
      assert.equal(buildCalls, 1, 'Non-idempotent build_project must NOT auto-replay after premature SSE end');
      assert.match(buildRes.content[0].text, /Not auto-replaying to avoid duplicate execution/);

      await router.close();
    } finally {
      await new Promise((resolve) => sseEndSrv.close(resolve));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('19. review fixes: explicit projectPath ignores stale parent/child cache matches, and multi-project Stop qualifies error paths', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-review19-'));
  try {
    // 1. IDEA-01: explicit projectPath must not be silently rewritten to a cached parent/child project
    const projA = join(tmp, 'parent-a');
    const childA = join(projA, 'child-module');
    const unopenedSubA = join(projA, 'sub-unopened');
    const projB = join(tmp, 'sibling-b');
    mkdirSync(childA, { recursive: true });
    mkdirSync(unopenedSubA, { recursive: true });
    mkdirSync(projB, { recursive: true });
    writeFileSync(join(projA, 'pom.xml'), '<project/>');
    writeFileSync(join(childA, 'pom.xml'), '<project/>');
    writeFileSync(join(projB, 'pom.xml'), '<project/>');

    const mock1 = await startMockIdeaServer({ openProjects: [projA, projB] });
    try {
      const router = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: mock1.url, PLUGIN_DATA: join(tmp, 'data-explicit-child') },
        openProjectsCacheTtlMs: 30_000,
      });

      // Warm knownOpenProjects cache to [projA, projB]; unopened submodule still self-heals to projA
      const subRes = await router.callCuratedTool('idea_search_symbol', { q: 'SubSym', projectPath: unopenedSubA });
      assert.ok(!subRes.isError, 'Unopened submodule path should still self-heal to parent projA');
      assert.equal(mock1.recordedCalls.at(-1).args.projectPath, canonicalizePath(projA));
      assert.equal(router.knownOpenProjects.length, 2);

      // User opens childA as an independent project in IDEA within the 30s cache TTL
      mock1.setOpenProjects([projA, projB, childA]);
      const childRes = await router.callCuratedTool('idea_search_symbol', { q: 'ChildOnly', projectPath: childA });
      assert.ok(!childRes.isError);
      assert.equal(
        mock1.recordedCalls.at(-1).args.projectPath,
        canonicalizePath(childA),
        'Explicit newly opened child projectPath must be routed to childA, not stale cached parent projA',
      );
      await router.close();
    } finally {
      await mock1.close();
    }

    // Reverse case: cached [childA, projB], then user opens parent projA -> explicit projectPath: projA hits projA
    const mock2 = await startMockIdeaServer({ openProjects: [childA, projB] });
    try {
      const router = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: mock2.url, PLUGIN_DATA: join(tmp, 'data-explicit-parent') },
        openProjectsCacheTtlMs: 30_000,
      });

      // While projA is not open, explicit projA self-heals to its single nested open project childA and caches [childA, projB]
      const nestedRes = await router.callCuratedTool('idea_search_symbol', { q: 'NestedSym', projectPath: projA });
      assert.ok(!nestedRes.isError);
      assert.equal(mock2.recordedCalls.at(-1).args.projectPath, canonicalizePath(childA));

      // Now IDEA opens projA itself -> explicit projA must reach projA directly
      mock2.setOpenProjects([childA, projB, projA]);
      const parentRes = await router.callCuratedTool('idea_search_symbol', { q: 'ParentOnly', projectPath: projA });
      assert.ok(!parentRes.isError);
      assert.equal(
        mock2.recordedCalls.at(-1).args.projectPath,
        canonicalizePath(projA),
        'Explicit newly opened parent projectPath must be routed to projA, not stale cached childA',
      );
      await router.close();
    } finally {
      await mock2.close();
    }

    // Symlink exact-match cache optimization must remain 1-RTT after warm-up
    const linkProjA = join(tmp, 'link-parent-a');
    symlinkSync(projA, linkProjA, process.platform === 'win32' ? 'junction' : 'dir');
    const mockSym = await startMockIdeaServer({
      openProjects: [linkProjA, projB],
      preserveRawOpenProjects: true,
    });
    try {
      const router = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: mockSym.url, PLUGIN_DATA: join(tmp, 'data-explicit-sym') },
        openProjectsCacheTtlMs: 30_000,
      });
      const firstSym = await router.callCuratedTool('idea_search_symbol', { q: 'Sym1', projectPath: projA });
      assert.ok(!firstSym.isError);
      assert.equal(mockSym.recordedCalls.at(-1).args.projectPath, linkProjA);
      const callsBefore = mockSym.recordedCalls.length;

      const secondSym = await router.callCuratedTool('idea_search_symbol', { q: 'Sym2', projectPath: projA });
      assert.ok(!secondSym.isError);
      assert.equal(mockSym.recordedCalls.length, callsBefore + 1, 'Cached exact symlink match should complete in 1 RTT');
      assert.equal(mockSym.recordedCalls.at(-1).args.projectPath, linkProjA);
      await router.close();
    } finally {
      await mockSym.close();
    }

    // 2. IDEA-04: multi-project Stop qualifies relative IDEA error paths with their tracked project file path
    const svcA = join(tmp, 'stop-svc-a');
    const svcB = join(tmp, 'stop-svc-b');
    mkdirSync(join(svcA, 'src'), { recursive: true });
    mkdirSync(join(svcB, 'src'), { recursive: true });
    writeFileSync(join(svcA, 'pom.xml'), '<project/>');
    writeFileSync(join(svcB, 'pom.xml'), '<project/>');
    const fileA = join(svcA, 'src', 'Service.kt');
    const fileB = join(svcB, 'src', 'Service.kt');
    writeFileSync(fileA, 'class ServiceA\n');
    writeFileSync(fileB, 'class ServiceB { fun x() = boom() }\n');

    const canonSvcB = canonicalizePath(svcB);
    const canonFileA = canonicalizePath(fileA);
    const canonFileB = canonicalizePath(fileB);
    const mockStop = await startMockIdeaServer({
      openProjects: [svcA, svcB],
      lintHandler: (files, resolvedProject) => files.map((f) => ({
        filePath: f,
        notAnalyzedReason: null,
        timedOut: false,
        problems: resolvedProject === canonSvcB
          ? [{ severity: 'ERROR', line: 3, column: 9, description: 'Unresolved reference: boom' }]
          : [],
      })),
    });
    const stopEnv = { AGY_IDEA_MCP_URL: mockStop.url, PLUGIN_DATA: join(tmp, 'data-multi-stop') };
    try {
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-multi-stop', workspacePaths: [svcA, svcB], toolCall: { name: 'edit_file', args: { Path: fileA } } },
        { env: stopEnv },
      );
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-multi-stop', workspacePaths: [svcA, svcB], toolCall: { name: 'edit_file', args: { Path: fileB } } },
        { env: stopEnv },
      );

      const multiStop = await runHookEvent(
        'Stop',
        { conversationId: 'conv-multi-stop', workspacePaths: [svcA, svcB], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        { env: stopEnv },
      );
      assert.equal(multiStop.decision, 'continue');
      assert.ok(
        multiStop.reason.includes(`${canonFileB}:3:9: Unresolved reference: boom`),
        `Multi-project Stop reason must include qualified path for svcB (got: ${multiStop.reason})`,
      );
      assert.ok(
        !multiStop.reason.includes(canonFileA),
        'Multi-project Stop reason must not misattribute svcB error to svcA',
      );

      // Single-project Stop keeps compact project-relative path format
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-single-stop', workspacePaths: [svcB], toolCall: { name: 'edit_file', args: { Path: fileB } } },
        { env: stopEnv },
      );
      const singleStop = await runHookEvent(
        'Stop',
        { conversationId: 'conv-single-stop', workspacePaths: [svcB], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        { env: stopEnv },
      );
      assert.equal(singleStop.decision, 'continue');
      assert.ok(
        singleStop.reason.includes('- src/Service.kt:3:9: Unresolved reference: boom'),
        `Single-project Stop reason should keep compact relative path (got: ${singleStop.reason})`,
      );
    } finally {
      await mockStop.close();
    }

    // Monorepo edge case: two submodules inferred as distinct rootKeys while IDEA opens parent monorepo
    const mono = join(tmp, 'mono');
    const modA = join(mono, 'mod-a');
    const modB = join(mono, 'mod-b');
    mkdirSync(join(modA, 'src'), { recursive: true });
    mkdirSync(join(modB, 'src'), { recursive: true });
    writeFileSync(join(modA, 'pom.xml'), '<project/>');
    writeFileSync(join(modB, 'pom.xml'), '<project/>');
    const modAFile = join(modA, 'src', 'App.kt');
    const modBFile = join(modB, 'src', 'App.kt');
    writeFileSync(modAFile, 'class AppA\n');
    writeFileSync(modBFile, 'class AppB\n');
    const canonModBFile = canonicalizePath(modBFile);

    const mockMono = await startMockIdeaServer({
      openProjects: [mono],
      lintHandler: (files) => files.map((f) => ({
        filePath: f,
        notAnalyzedReason: null,
        timedOut: false,
        problems: f.includes('mod-b')
          ? [{ severity: 'ERROR', line: 4, column: 5, description: 'Broken in mod-b' }]
          : [],
      })),
    });
    const monoEnv = { AGY_IDEA_MCP_URL: mockMono.url, PLUGIN_DATA: join(tmp, 'data-mono-stop') };
    try {
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-mono-stop', workspacePaths: [mono], toolCall: { name: 'edit_file', args: { Path: modAFile } } },
        { env: monoEnv },
      );
      await runHookEvent(
        'PostToolUse',
        { conversationId: 'conv-mono-stop', workspacePaths: [mono], toolCall: { name: 'edit_file', args: { Path: modBFile } } },
        { env: monoEnv },
      );
      const monoStop = await runHookEvent(
        'Stop',
        { conversationId: 'conv-mono-stop', workspacePaths: [mono], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        { env: monoEnv },
      );
      assert.equal(monoStop.decision, 'continue');
      assert.ok(
        monoStop.reason.includes(`${canonModBFile}:4:5: Broken in mod-b`),
        `Monorepo multi-module Stop must resolve exact file path without duplicating subdir (got: ${monoStop.reason})`,
      );
    } finally {
      await mockMono.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('20. symlink install protection (I01), rerouted relative path anchoring (I02), and stale roots/list_changed guard (I03)', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-idea-i01-i03-'));
  try {
    // 1. I01: install-plugin.mjs refuses to overwrite a plugin dir symlink pointing to another checkout (or dangling target)
    const otherCheckout = join(tmp, 'checkout-a');
    mkdirSync(join(otherCheckout, 'src'), { recursive: true });
    mkdirSync(join(otherCheckout, 'skills'), { recursive: true });
    const sentinelSrc = join(otherCheckout, 'src', 'uncommitted.mjs');
    const sentinelSkill = join(otherCheckout, 'skills', 'draft.md');
    const sentinelManifest = join(otherCheckout, 'plugin.json');
    writeFileSync(sentinelSrc, 'export const keep = true;\n');
    writeFileSync(sentinelSkill, '# keep me\n');
    writeFileSync(sentinelManifest, JSON.stringify({ name: 'agy-idea', version: '0.0.0-dev' }));

    const runInstallWithHome = (homeDir) => new Promise((resolve) => {
      const proc = spawn(process.execPath, [join(REPO_ROOT, 'scripts', 'install-plugin.mjs')], {
        env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      proc.stdout.on('data', (d) => { out += d.toString('utf-8'); });
      proc.stderr.on('data', (d) => { err += d.toString('utf-8'); });
      proc.on('close', (code) => resolve({ code, out, err }));
    });

    const otherHome = join(tmp, 'home-other-checkout');
    const otherPluginsParent = join(otherHome, '.gemini', 'config', 'plugins');
    mkdirSync(otherPluginsParent, { recursive: true });
    const otherPluginLink = join(otherPluginsParent, 'agy-idea');
    symlinkSync(otherCheckout, otherPluginLink, process.platform === 'win32' ? 'junction' : 'dir');
    const otherInstall = await runInstallWithHome(otherHome);
    assert.equal(otherInstall.code, 1, 'install-plugin must fail when plugin dir symlinks to another checkout');
    assert.match(otherInstall.err, /Refusing to overwrite symlinked plugin dir/);
    assert.ok(lstatSync(otherPluginLink).isSymbolicLink(), 'Existing symlink must remain intact');
    assert.equal(readFileSync(sentinelSrc, 'utf-8'), 'export const keep = true;\n');
    assert.equal(readFileSync(sentinelSkill, 'utf-8'), '# keep me\n');
    assert.equal(JSON.parse(readFileSync(sentinelManifest, 'utf-8')).version, '0.0.0-dev');

    const danglingHome = join(tmp, 'home-dangling');
    const danglingPluginsParent = join(danglingHome, '.gemini', 'config', 'plugins');
    mkdirSync(danglingPluginsParent, { recursive: true });
    const danglingLink = join(danglingPluginsParent, 'agy-idea');
    symlinkSync(join(tmp, 'deleted-checkout'), danglingLink, process.platform === 'win32' ? 'junction' : 'dir');
    const danglingInstall = await runInstallWithHome(danglingHome);
    assert.equal(danglingInstall.code, 1, 'install-plugin must fail on dangling plugin dir symlink');
    assert.match(danglingInstall.err, /Refusing to overwrite symlinked plugin dir/);
    assert.ok(lstatSync(danglingLink).isSymbolicLink());

    // 2. I02: relative file paths are re-anchored when routing switches between submodule and parent project
    const monoDir = join(tmp, 'mono-i02');
    const modDir = join(monoDir, 'module');
    mkdirSync(join(monoDir, 'src'), { recursive: true });
    mkdirSync(join(modDir, 'src'), { recursive: true });
    writeFileSync(join(monoDir, 'settings.gradle'), 'include(":module")\n');
    writeFileSync(join(monoDir, 'build.gradle.kts'), '// root\n');
    writeFileSync(join(modDir, 'build.gradle'), 'plugins { id "java" }\n');
    writeFileSync(join(modDir, 'build.gradle.kts'), '// module\n');
    writeFileSync(join(monoDir, 'src', 'Item.kt'), 'class RootItem\n');
    writeFileSync(join(modDir, 'src', 'Item.kt'), 'class ModuleItem\n');
    writeFileSync(join(modDir, 'src', 'Other.kt'), 'class ModuleOther\n');
    writeFileSync(join(modDir, 'src', 'ModuleOnly.kt'), 'class ModuleOnly\n');
    const canonMono = canonicalizePath(monoDir);
    const canonMod = canonicalizePath(modDir);

    const parentMock = await startMockIdeaServer({ openProjects: [monoDir] });
    try {
      const parentRouter = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: parentMock.url, PLUGIN_DATA: join(tmp, 'data-i02-parent') },
      });

      const symRes = await parentRouter.callCuratedTool('idea_symbol_info', {
        projectPath: modDir,
        filePath: 'src/Item.kt',
        line: 1,
        column: 7,
      });
      assert.ok(!symRes.isError);
      const symCalls = parentMock.recordedCalls.filter((c) => c.name === 'get_symbol_info');
      assert.equal(symCalls.length, 2);
      assert.equal(canonicalizePath(symCalls[0].args.projectPath), canonMod);
      assert.equal(symCalls[0].args.filePath, 'src/Item.kt');
      assert.equal(canonicalizePath(symCalls[1].args.projectPath), canonMono);
      assert.equal(symCalls[1].args.filePath, 'module/src/Item.kt');

      const renameRes = await parentRouter.callCuratedTool('idea_rename_symbol', {
        projectPath: modDir,
        pathInProject: 'src/Item.kt',
        symbolName: 'ModuleItem',
        newName: 'RenamedItem',
      });
      assert.ok(!renameRes.isError);
      const renameCalls = parentMock.recordedCalls.filter((c) => c.name === 'rename_refactoring');
      assert.equal(renameCalls.length, 2);
      assert.equal(canonicalizePath(renameCalls[1].args.projectPath), canonMono);
      assert.equal(renameCalls[1].args.pathInProject, 'module/src/Item.kt');

      const searchRes = await parentRouter.callCuratedTool('idea_search_symbol', {
        projectPath: modDir,
        q: 'ModuleItem',
        paths: ['.'],
      });
      assert.ok(!searchRes.isError);
      const searchCalls = parentMock.recordedCalls.filter((c) => c.name === 'search_symbol');
      assert.deepEqual(searchCalls[searchCalls.length - 1].args.paths, ['module']);

      // Implicit single upstreamRoot on submodule also re-anchors relative path to opened parent
      parentRouter.setUpstreamRoots([pathToFileURL(modDir).href]);
      const wsSymRes = await parentRouter.callCuratedTool('idea_symbol_info', {
        filePath: 'src/Item.kt',
        line: 1,
        column: 7,
      });
      assert.ok(!wsSymRes.isError);
      const lastSym = parentMock.recordedCalls.filter((c) => c.name === 'get_symbol_info').at(-1);
      assert.equal(canonicalizePath(lastSym.args.projectPath), canonMono);
      assert.equal(lastSym.args.filePath, 'module/src/Item.kt');

      // I2: mixed absolute + relative paths in a batch keep single upstreamRoot as relative base
      const mixedDiagRes = await parentRouter.callCuratedTool('idea_diagnostics', {
        files: ['src/Item.kt', join(modDir, 'src', 'Other.kt')],
      });
      assert.ok(!mixedDiagRes.isError);
      const mixedDiagCall = parentMock.recordedCalls.filter((c) => c.name === 'lint_files').at(-1);
      assert.equal(canonicalizePath(mixedDiagCall.args.projectPath), canonMono);
      assert.deepEqual(mixedDiagCall.args.files, ['module/src/Item.kt', 'module/src/Other.kt']);

      // Unrelated project absolute hint must not adopt unrelated workspace root prefix for relative items
      const unrelatedDir = join(tmp, 'unrelated-i02');
      mkdirSync(join(unrelatedDir, 'src'), { recursive: true });
      writeFileSync(join(unrelatedDir, 'pom.xml'), '<project/>');
      writeFileSync(join(unrelatedDir, 'src', 'Ext.kt'), 'class Ext\n');
      const unrelatedMock = await startMockIdeaServer({ openProjects: [unrelatedDir] });
      try {
        const unrelatedRouter = new IdeaBridgeRouter({
          env: { AGY_IDEA_MCP_URL: unrelatedMock.url, PLUGIN_DATA: join(tmp, 'data-i02-unrelated') },
        });
        unrelatedRouter.setUpstreamRoots([pathToFileURL(modDir).href]);
        const unrelatedRes = await unrelatedRouter.callCuratedTool('idea_diagnostics', {
          files: ['src/Item.kt', join(unrelatedDir, 'src', 'Ext.kt')],
        });
        assert.ok(!unrelatedRes.isError);
        const unrelatedCall = unrelatedMock.recordedCalls.filter((c) => c.name === 'lint_files').at(-1);
        assert.equal(canonicalizePath(unrelatedCall.args.projectPath), canonicalizePath(unrelatedDir));
        assert.deepEqual(unrelatedCall.args.files, ['src/Item.kt', 'src/Ext.kt']);
        await unrelatedRouter.close();
      } finally {
        await unrelatedMock.close();
      }

      // Implicit base fallback must not match files outside projectRoot via leading ".."
      const outsidePeer = join(tmp, 'outside-peer.kt');
      writeFileSync(outsidePeer, 'class Outside\n');
      assert.equal(
        toProjectRelativePath(monoDir, '../outside-peer.kt', { root: modDir, implicit: true }),
        'outside-peer.kt',
        'Relative path escaping baseRoot into projectRoot must re-anchor inside projectRoot rather than matching external file',
      );

      await parentRouter.close();
    } finally {
      await parentMock.close();
    }

    // Reverse (parent -> submodule) and subdirectory workspace non-duplication
    const modMock = await startMockIdeaServer({ openProjects: [modDir] });
    try {
      const modRouter = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: modMock.url, PLUGIN_DATA: join(tmp, 'data-i02-mod') },
      });

      const fromParent = await modRouter.callCuratedTool('idea_symbol_info', {
        projectPath: monoDir,
        filePath: 'module/src/Item.kt',
        line: 1,
        column: 7,
      });
      assert.ok(!fromParent.isError);
      const fromParentCall = modMock.recordedCalls.filter((c) => c.name === 'get_symbol_info').at(-1);
      assert.equal(canonicalizePath(fromParentCall.args.projectPath), canonMod);
      assert.equal(fromParentCall.args.filePath, 'src/Item.kt');

      // I1: explicit parent projectPath with an existing root-level relative file MUST NOT silently reroute
      // to a same-named file inside an opened submodule (especially for write tools like rename)
      const callsBeforeRootRename = modMock.recordedCalls.length;
      const blockedRootRename = await modRouter.callCuratedTool('idea_rename_symbol', {
        projectPath: monoDir,
        pathInProject: 'build.gradle.kts',
        symbolName: 'rootTask',
        newName: 'renamedTask',
      });
      assert.equal(blockedRootRename.isError, true);
      assert.match(blockedRootRename.content[0].text, /Refusing to reroute/);
      const rootRenameCalls = modMock.recordedCalls.slice(callsBeforeRootRename);
      assert.equal(rootRenameCalls.length, 1, 'Must stop after parent projectPath rejection without retrying submodule');
      assert.equal(canonicalizePath(rootRenameCalls[0].args.projectPath), canonMono);

      const callsBeforeRootSym = modMock.recordedCalls.length;
      const blockedRootSym = await modRouter.callCuratedTool('idea_symbol_info', {
        projectPath: monoDir,
        filePath: 'src/Item.kt',
        line: 1,
        column: 7,
      });
      assert.equal(blockedRootSym.isError, true);
      assert.match(blockedRootSym.content[0].text, /Refusing to reroute/);
      assert.equal(modMock.recordedCalls.length - callsBeforeRootSym, 1);

      // Submodule-only relative path (does not exist under parent root) is still preserved on submodule retry
      const keepSubRel = await modRouter.callCuratedTool('idea_symbol_info', {
        projectPath: monoDir,
        filePath: 'src/ModuleOnly.kt',
        line: 1,
        column: 7,
      });
      assert.ok(!keepSubRel.isError);
      const keepSubCall = modMock.recordedCalls.filter((c) => c.name === 'get_symbol_info').at(-1);
      assert.equal(canonicalizePath(keepSubCall.args.projectPath), canonMod);
      assert.equal(keepSubCall.args.filePath, 'src/ModuleOnly.kt');

      // Cached open submodule must not bypass I1 guard for single parent upstreamRoot or mixed argHints
      modRouter.setUpstreamRoots([pathToFileURL(monoDir).href]);
      const callsBeforeWsRootLint = modMock.recordedCalls.length;
      const blockedWsRootLint = await modRouter.callCuratedTool('idea_diagnostics', {
        files: ['build.gradle.kts'],
      });
      assert.equal(blockedWsRootLint.isError, true);
      assert.match(blockedWsRootLint.content[0].text, /Refusing to reroute/);
      const wsRootLintCalls = modMock.recordedCalls.slice(callsBeforeWsRootLint);
      assert.equal(wsRootLintCalls.length, 1, 'Cached open submodule must not be queried with parent-root file');
      assert.equal(canonicalizePath(wsRootLintCalls[0].args.projectPath), canonMono);

      const callsBeforeMixedRootLint = modMock.recordedCalls.length;
      const blockedMixedRootLint = await modRouter.callCuratedTool('idea_diagnostics', {
        files: [join(modDir, 'src', 'Other.kt'), 'build.gradle.kts'],
      });
      assert.equal(blockedMixedRootLint.isError, true);
      assert.match(blockedMixedRootLint.content[0].text, /Refusing to reroute/);
      const mixedRootLintCalls = modMock.recordedCalls.slice(callsBeforeMixedRootLint);
      assert.equal(mixedRootLintCalls.length, 1);
      assert.equal(canonicalizePath(mixedRootLintCalls[0].args.projectPath), canonMono);

      // Subdirectory workspace root does not duplicate "src/" when caller passes project-relative path,
      // while workspace-relative "Item.kt" re-anchors to "src/Item.kt"
      modRouter.setUpstreamRoots([pathToFileURL(join(modDir, 'src')).href]);
      await modRouter.callCuratedTool('idea_symbol_info', {
        filePath: 'src/Item.kt',
        line: 1,
        column: 7,
      });
      assert.equal(modMock.recordedCalls.filter((c) => c.name === 'get_symbol_info').at(-1).args.filePath, 'src/Item.kt');
      await modRouter.callCuratedTool('idea_symbol_info', {
        filePath: 'Item.kt',
        line: 1,
        column: 7,
      });
      assert.equal(modMock.recordedCalls.filter((c) => c.name === 'get_symbol_info').at(-1).args.filePath, 'src/Item.kt');

      await modRouter.close();
    } finally {
      await modMock.close();
    }

    // 2b. Single unambiguous SessionStart fallback workspace hint re-anchors relative paths and keeps I1 guard
    const fbMonoDir = join(tmp, 'mono-fallback');
    const fbModDir = join(fbMonoDir, 'orders');
    mkdirSync(join(fbMonoDir, 'src'), { recursive: true });
    mkdirSync(join(fbModDir, '.idea'), { recursive: true });
    mkdirSync(join(fbModDir, 'src'), { recursive: true });
    writeFileSync(join(fbMonoDir, 'settings.gradle.kts'), 'include(":orders")\n');
    writeFileSync(join(fbMonoDir, 'build.gradle.kts'), '// root\n');
    writeFileSync(join(fbMonoDir, 'src', 'Root.kt'), 'class Root\n');
    writeFileSync(join(fbModDir, 'build.gradle.kts'), '// orders\n');
    const canonFbMono = canonicalizePath(fbMonoDir);
    const canonFbMod = canonicalizePath(fbModDir);

    const fbParentData = join(tmp, 'data-fallback-sub');
    mkdirSync(join(fbParentData, 'workspaces'), { recursive: true });
    writeFileSync(
      join(fbParentData, 'workspaces', 'session-1.json'),
      JSON.stringify({ roots: [fbModDir], confirmedJvm: true, updatedAt: Date.now() }),
    );
    const fbParentMock = await startMockIdeaServer({ openProjects: [fbMonoDir] });
    try {
      const fbParentRouter = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: fbParentMock.url, PLUGIN_DATA: fbParentData },
      });

      // Uncached retry: fallback submodule -> opened parent re-anchors build.gradle.kts to orders/build.gradle.kts
      const fbRetryRes = await fbParentRouter.callCuratedTool('idea_symbol_info', {
        filePath: 'build.gradle.kts',
        line: 1,
        column: 1,
      });
      assert.ok(!fbRetryRes.isError);
      const fbRetryCalls = fbParentMock.recordedCalls.filter((c) => c.name === 'get_symbol_info');
      assert.equal(fbRetryCalls.length, 2);
      assert.equal(canonicalizePath(fbRetryCalls[0].args.projectPath), canonFbMod);
      assert.equal(fbRetryCalls[0].args.filePath, 'build.gradle.kts');
      assert.equal(canonicalizePath(fbRetryCalls[1].args.projectPath), canonFbMono);
      assert.equal(fbRetryCalls[1].args.filePath, 'orders/build.gradle.kts');

      // Cached open parent: single request directly re-anchors relative path
      const callsBeforeCachedFb = fbParentMock.recordedCalls.length;
      const fbCachedRes = await fbParentRouter.callCuratedTool('idea_symbol_info', {
        filePath: 'build.gradle.kts',
        line: 1,
        column: 1,
      });
      assert.ok(!fbCachedRes.isError);
      const fbCachedCalls = fbParentMock.recordedCalls.slice(callsBeforeCachedFb);
      assert.equal(fbCachedCalls.length, 1);
      assert.equal(canonicalizePath(fbCachedCalls[0].args.projectPath), canonFbMono);
      assert.equal(fbCachedCalls[0].args.filePath, 'orders/build.gradle.kts');

      // Implicit base preserves paths already relative to parent project
      const fbAlreadyPrefixed = await fbParentRouter.callCuratedTool('idea_symbol_info', {
        filePath: 'orders/build.gradle.kts',
        line: 1,
        column: 1,
      });
      assert.ok(!fbAlreadyPrefixed.isError);
      assert.equal(
        fbParentMock.recordedCalls.filter((c) => c.name === 'get_symbol_info').at(-1).args.filePath,
        'orders/build.gradle.kts',
      );
      const fbParentOnlyFile = await fbParentRouter.callCuratedTool('idea_symbol_info', {
        filePath: 'settings.gradle.kts',
        line: 1,
        column: 1,
      });
      assert.ok(!fbParentOnlyFile.isError);
      assert.equal(
        fbParentMock.recordedCalls.filter((c) => c.name === 'get_symbol_info').at(-1).args.filePath,
        'settings.gradle.kts',
      );

      // Strict layer boundary: argHints does not borrow weak fallbackRoots when upstreamRoots is absent
      const fbArgHintsRes = await fbParentRouter.callCuratedTool('idea_diagnostics', {
        files: [join(fbMonoDir, 'src', 'Root.kt'), 'build.gradle.kts'],
      });
      assert.ok(!fbArgHintsRes.isError);
      const fbArgHintsCall = fbParentMock.recordedCalls.filter((c) => c.name === 'lint_files').at(-1);
      assert.equal(canonicalizePath(fbArgHintsCall.args.projectPath), canonFbMono);
      assert.deepEqual(fbArgHintsCall.args.files, ['src/Root.kt', 'build.gradle.kts']);

      await fbParentRouter.close();
    } finally {
      await fbParentMock.close();
    }

    // Reverse fallback: SessionStart points to parent, IDEA only opens submodule -> I1 blocks reroute & cached bypass
    const fbModData = join(tmp, 'data-fallback-parent');
    mkdirSync(join(fbModData, 'workspaces'), { recursive: true });
    writeFileSync(
      join(fbModData, 'workspaces', 'session-1.json'),
      JSON.stringify({ roots: [fbMonoDir], confirmedJvm: true, updatedAt: Date.now() }),
    );
    const fbModMock = await startMockIdeaServer({ openProjects: [fbModDir] });
    try {
      const fbModRouter = new IdeaBridgeRouter({
        env: { AGY_IDEA_MCP_URL: fbModMock.url, PLUGIN_DATA: fbModData },
      });

      const callsBeforeFbBlock = fbModMock.recordedCalls.length;
      const blockedFbRename = await fbModRouter.callCuratedTool('idea_rename_symbol', {
        pathInProject: 'build.gradle.kts',
        symbolName: 'rootTask',
        newName: 'renamedTask',
      });
      assert.equal(blockedFbRename.isError, true);
      assert.match(blockedFbRename.content[0].text, /Refusing to reroute/);
      const fbBlockCalls = fbModMock.recordedCalls.slice(callsBeforeFbBlock);
      assert.equal(fbBlockCalls.length, 1);
      assert.equal(canonicalizePath(fbBlockCalls[0].args.projectPath), canonFbMono);

      // Cached open submodule still enforces I1 guard on fallback parent workspace
      const callsBeforeFbCachedBlock = fbModMock.recordedCalls.length;
      const blockedFbCachedDiag = await fbModRouter.callCuratedTool('idea_diagnostics', {
        files: ['build.gradle.kts'],
      });
      assert.equal(blockedFbCachedDiag.isError, true);
      assert.match(blockedFbCachedDiag.content[0].text, /Refusing to reroute/);
      const fbCachedBlockCalls = fbModMock.recordedCalls.slice(callsBeforeFbCachedBlock);
      assert.equal(fbCachedBlockCalls.length, 1);
      assert.equal(canonicalizePath(fbCachedBlockCalls[0].args.projectPath), canonFbMono);

      // Parent-relative path inside the opened submodule still strips prefix and succeeds
      const allowedFbSub = await fbModRouter.callCuratedTool('idea_symbol_info', {
        filePath: 'orders/build.gradle.kts',
        line: 1,
        column: 1,
      });
      assert.ok(!allowedFbSub.isError);
      const allowedFbSubCall = fbModMock.recordedCalls.filter((c) => c.name === 'get_symbol_info').at(-1);
      assert.equal(canonicalizePath(allowedFbSubCall.args.projectPath), canonFbMod);
      assert.equal(allowedFbSubCall.args.filePath, 'build.gradle.kts');

      await fbModRouter.close();
    } finally {
      await fbModMock.close();
    }

    // 3. I03: notifications/roots/list_changed blocks stale-root routing on timeout until latest roots/list settles
    const svcA = join(tmp, 'svc-a');
    const svcB = join(tmp, 'svc-b');
    mkdirSync(join(svcA, 'src'), { recursive: true });
    mkdirSync(join(svcB, 'src'), { recursive: true });
    writeFileSync(join(svcA, 'pom.xml'), '<project/>');
    writeFileSync(join(svcB, 'pom.xml'), '<project/>');
    const fileB = join(svcB, 'src', 'App.kt');
    writeFileSync(fileB, 'class AppB\n');
    const canonA = canonicalizePath(svcA);
    const canonB = canonicalizePath(svcB);

    const mockRoots = await startMockIdeaServer({ openProjects: [svcA, svcB] });
    try {
      const input = new PassThrough();
      const output = new PassThrough();
      const handle = startStdioMcpServer({
        input,
        output,
        env: { AGY_IDEA_MCP_URL: mockRoots.url, PLUGIN_DATA: join(tmp, 'data-i03-roots') },
        rootsTimeoutMs: 40,
      });

      let outBuf = '';
      const rootsReqIds = [];
      const waiters = new Map();
      output.on('data', (chunk) => {
        outBuf += chunk.toString('utf-8');
        let idx;
        while ((idx = outBuf.indexOf('\n')) !== -1) {
          const line = outBuf.slice(0, idx).trim();
          outBuf = outBuf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'roots/list' && msg.id !== undefined) {
            rootsReqIds.push(msg.id);
          } else if (msg.id !== undefined) {
            const w = waiters.get(msg.id);
            if (w) {
              waiters.delete(msg.id);
              w(msg);
            }
          }
        }
      });

      const sendRpc = (msg) => input.write(`${JSON.stringify(msg)}\n`);
      const callAndWait = (id, method, params) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for RPC id=${id}`)), 3_000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        sendRpc({ jsonrpc: '2.0', id, method, params });
      });

      await callAndWait(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: { roots: { listChanged: true } } });
      sendRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(rootsReqIds.length, 1);
      sendRpc({ jsonrpc: '2.0', id: rootsReqIds[0], result: { roots: [{ uri: pathToFileURL(svcA).href }] } });
      await new Promise((r) => setTimeout(r, 15));

      const initialSearch = await callAndWait(2, 'tools/call', { name: 'idea_search_symbol', arguments: { q: 'Alpha' } });
      assert.ok(!initialSearch.result.isError);
      assert.equal(canonicalizePath(mockRoots.recordedCalls.at(-1).args.projectPath), canonA);

      // Workspace switches A -> B, host delays roots/list past 40ms timeout
      sendRpc({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
      await new Promise((r) => setTimeout(r, 65));
      assert.equal(rootsReqIds.length, 2);

      const callsBeforeStale = mockRoots.recordedCalls.length;
      const staleSearch = await callAndWait(3, 'tools/call', { name: 'idea_search_symbol', arguments: { q: 'Beta' } });
      assert.equal(staleSearch.result.isError, true);
      assert.match(staleSearch.result.content[0].text, /Workspace roots changed/);
      const staleRename = await callAndWait(4, 'tools/call', {
        name: 'idea_rename_symbol',
        arguments: { pathInProject: 'src/App.kt', symbolName: 'Old', newName: 'New' },
      });
      assert.equal(staleRename.result.isError, true);
      assert.match(staleRename.result.content[0].text, /Workspace roots changed/);
      assert.equal(mockRoots.recordedCalls.length, callsBeforeStale, 'Stale roots must never route tool calls to old project A');

      // Explicit projectPath and absolute file arguments still succeed while roots/list is pending
      const explicitDuringStale = await callAndWait(5, 'tools/call', {
        name: 'idea_search_symbol',
        arguments: { q: 'ExplicitB', projectPath: svcB },
      });
      assert.ok(!explicitDuringStale.result.isError);
      assert.equal(canonicalizePath(mockRoots.recordedCalls.at(-1).args.projectPath), canonB);

      const absDuringStale = await callAndWait(6, 'tools/call', {
        name: 'idea_diagnostics',
        arguments: { files: [fileB] },
      });
      assert.ok(!absDuringStale.result.isError);
      assert.equal(canonicalizePath(mockRoots.recordedCalls.at(-1).args.projectPath), canonB);

      // Mixed absolute + relative paths still depend on workspace roots and must be blocked while stale
      const callsBeforeMixedStale = mockRoots.recordedCalls.length;
      const mixedDuringStale = await callAndWait(10, 'tools/call', {
        name: 'idea_diagnostics',
        arguments: { files: [fileB, 'src/App.kt'] },
      });
      assert.equal(mixedDuringStale.result.isError, true);
      assert.match(mixedDuringStale.result.content[0].text, /Workspace roots changed/);
      assert.equal(mockRoots.recordedCalls.length, callsBeforeMixedStale);

      // Two overlapping list_changed notifications: older response must NOT clear stale while newer is still pending
      sendRpc({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
      await new Promise((r) => setTimeout(r, 65));
      assert.equal(rootsReqIds.length, 3);
      sendRpc({ jsonrpc: '2.0', id: rootsReqIds[1], result: { roots: [{ uri: pathToFileURL(svcA).href }] } });
      await new Promise((r) => setTimeout(r, 15));
      const stillStale = await callAndWait(7, 'tools/call', { name: 'idea_search_symbol', arguments: { q: 'StillStale' } });
      assert.equal(stillStale.result.isError, true);
      assert.match(stillStale.result.content[0].text, /Workspace roots changed/);

      // Latest roots/list response settles to svcB and unblocks relative calls
      sendRpc({ jsonrpc: '2.0', id: rootsReqIds[2], result: { roots: [{ uri: pathToFileURL(svcB).href }] } });
      await new Promise((r) => setTimeout(r, 15));
      const settledSearch = await callAndWait(8, 'tools/call', { name: 'idea_search_symbol', arguments: { q: 'Gamma' } });
      assert.ok(!settledSearch.result.isError);
      assert.equal(canonicalizePath(mockRoots.recordedCalls.at(-1).args.projectPath), canonB);

      // Error response to roots/list clears stale cached roots instead of deadlocking or routing to old project
      sendRpc({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(rootsReqIds.length, 4);
      sendRpc({ jsonrpc: '2.0', id: rootsReqIds[3], error: { code: -32601, message: 'roots/list unsupported' } });
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(handle.router.upstreamRoots, []);
      assert.equal(handle.router.upstreamRootsStale, false);

      // Empty result object `{}` (omitted `roots` field) also clears stale instead of wedging forever
      sendRpc({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(rootsReqIds.length, 5);
      sendRpc({ jsonrpc: '2.0', id: rootsReqIds[4], result: {} });
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(handle.router.upstreamRoots, []);
      assert.equal(handle.router.upstreamRootsStale, false);

      // Overlapping list_changed while tools/call is waiting seamlessly follows newer in-flight roots/list
      sendRpc({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(rootsReqIds.length, 6);
      const overlappingCall = callAndWait(9, 'tools/call', { name: 'idea_search_symbol', arguments: { q: 'Delta' } });
      sendRpc({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(rootsReqIds.length, 7);
      sendRpc({ jsonrpc: '2.0', id: rootsReqIds[5], result: { roots: [{ uri: pathToFileURL(svcA).href }] } });
      sendRpc({ jsonrpc: '2.0', id: rootsReqIds[6], result: { roots: [{ uri: pathToFileURL(svcB).href }] } });
      const overlappingRes = await overlappingCall;
      assert.ok(!overlappingRes.result.isError, `Expected overlapping call to settle on svcB, got: ${JSON.stringify(overlappingRes)}`);
      assert.equal(canonicalizePath(mockRoots.recordedCalls.at(-1).args.projectPath), canonB);

      await handle.close();
    } finally {
      await mockRoots.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
