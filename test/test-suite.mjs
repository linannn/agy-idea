import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  isVirtualIdePath,
  matchOpenProjectRoot,
  parseMcpServerXml,
  toProjectRelativePath,
} from '../src/discovery.mjs';
import { runHookEvent } from '../src/hook-runner.mjs';
import { IdeaBridgeRouter, startStdioMcpServer } from '../src/mcp-bridge.mjs';
import { discoverAndConnectIdeaClient, StreamableHttpClient } from '../src/stream-client.mjs';
import {
  assertUpstreamToolAllowed,
  BLOCKED_UPSTREAM_TOOLS,
  CORE_TOOL_DEFINITIONS,
  DEBUGGER_CORE_TOOL_DEFINITIONS,
  getExposedMcpTools,
} from '../src/tool-catalog.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(__dirname);

/**
 * Starts a realistic Mock IntelliJ IDEA 2026.2 `/stream` MCP Server.
 * Supports session IDs, SSE or JSON responses, session expiration (404), and multi-project routing.
 */
async function startMockIdeaServer(options = {}) {
  const openProjects = (options.openProjects || []).map((p) => canonicalizePath(p));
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
          const canonArg = canonicalizePath(callArgs.projectPath);
          resolvedProject = openProjects.find((p) => p === canonArg) || '';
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
          const items = files.map((f) => ({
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

        if (name === 'open_file_in_editor') {
          sendReply(res, sid, {
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: 'kotlin.Unit' }] },
          });
          return;
        }

        if (name === 'get_all_open_file_paths') {
          const payload = {
            activeFilePath: 'src/main/java/demo/App.java',
            openFiles: ['src/main/java/demo/App.java'],
          };
          sendReply(res, sid, {
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
          });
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

test('2. tool-catalog: enforces blacklist, strips hijacking prompts, sets 3 eager tools, and toggles debugger group', () => {
  const defaultTools = getExposedMcpTools({ AGY_IDEA_DEBUGGER: 'off' }, '/nonexistent');
  assert.equal(defaultTools.length, 8);

  const exposedNames = new Set(defaultTools.map((t) => t.name));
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
  assert.ok(serializedSchema.length < 8_000, `Schema should stay compact (actual=${serializedSchema.length} chars)`);

  // Verify mcp_config.json marks exactly the 3 high-frequency tools as eager
  const mcpConfig = JSON.parse(readFileSync(join(REPO_ROOT, 'mcp_config.json'), 'utf-8'));
  const configuredTools = mcpConfig?.mcpServers?.['agy-idea']?.tools || {};
  const eagerNames = Object.entries(configuredTools)
    .filter(([, cfg]) => cfg?.eager === true)
    .map(([name]) => name)
    .sort();
  assert.deepEqual(eagerNames, ['idea_diagnostics', 'idea_read_decompiled', 'idea_search_symbol']);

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
    await new Promise((r) => setTimeout(r, 50));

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
  } finally {
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
