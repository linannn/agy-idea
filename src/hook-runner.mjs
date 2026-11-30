#!/usr/bin/env node
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalizePath, inferProjectRootFromPath, resolveDataDir } from './discovery.mjs';
import { IdeaBridgeRouter } from './mcp-bridge.mjs';

const JVM_SOURCE_EXTENSIONS = new Set(['.java', '.kt', '.kts', '.scala', '.groovy']);
const EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const STALE_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REPORTED_ERRORS = 15;
const MAX_REASON_CHARS = 2400;

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmpFile, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmpFile, filePath);
  } catch {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // ignore cleanup failure
    }
  }
}

export function safeConversationKey(conversationId) {
  const raw = String(conversationId || 'default').trim() || 'default';
  if (/^[a-zA-Z0-9_-]{1,80}$/.test(raw)) {
    return raw;
  }
  const prefix = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return `${prefix || 'conv'}_${hash}`;
}

function extractEditedFilePath(args = {}) {
  if (!args || typeof args !== 'object') return '';
  const candidate =
    args.Path
    ?? args.path
    ?? args.TargetFile
    ?? args.targetFile
    ?? args.file_path
    ?? args.filePath
    ?? '';
  return typeof candidate === 'string' ? candidate.trim() : '';
}

export function isJvmSourceFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const ext = extname(filePath.trim()).toLowerCase();
  return JVM_SOURCE_EXTENSIONS.has(ext);
}

function resolveEditedAbsolutePath(rawPath, payload) {
  if (isAbsolute(rawPath)) {
    return canonicalizePath(rawPath);
  }
  const baseCandidates = [
    typeof payload?.cwd === 'string' ? payload.cwd.trim() : '',
    ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
    process.cwd(),
  ].filter(Boolean);

  for (const base of baseCandidates) {
    const candidate = resolve(base, rawPath);
    if (existsSync(candidate)) {
      return canonicalizePath(candidate);
    }
  }
  const fallbackBase = baseCandidates[0] || process.cwd();
  return canonicalizePath(resolve(fallbackBase, rawPath));
}

function recordActiveWorkspace(dataDir, payload) {
  const workspacePaths = Array.isArray(payload?.workspacePaths)
    ? payload.workspacePaths.filter((p) => typeof p === 'string' && p.trim())
    : [];
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd.trim() : '';
  if (workspacePaths.length === 0 && !cwd) return;

  const hintFile = join(dataDir, 'active-workspace.json');
  try {
    if (existsSync(hintFile)) {
      const prev = JSON.parse(readFileSync(hintFile, 'utf-8'));
      const sameWs = JSON.stringify(prev?.workspacePaths || []) === JSON.stringify(workspacePaths);
      const sameCwd = (prev?.cwd || '') === cwd;
      if (sameWs && sameCwd) return;
    }
  } catch {
    // overwrite invalid hint file
  }
  atomicWriteJson(hintFile, {
    workspacePaths,
    cwd,
    updatedAt: Date.now(),
  });
}

function readDirtyLog(dirtyLogFile) {
  const files = [];
  let workspacePaths = [];
  try {
    if (!existsSync(dirtyLogFile)) return { files, workspacePaths };
    const lines = readFileSync(dirtyLogFile, 'utf-8').split('\n').filter(Boolean);
    const seen = new Set();
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (typeof entry?.path === 'string' && !seen.has(entry.path)) {
          seen.add(entry.path);
          files.push(entry.path);
        }
        if (Array.isArray(entry?.workspacePaths) && entry.workspacePaths.length > 0) {
          workspacePaths = entry.workspacePaths;
        }
      } catch {
        // ignore partial line
      }
    }
  } catch {
    // ignore read failure
  }
  return { files, workspacePaths };
}

function loadContinuationCount(guardFile) {
  try {
    if (existsSync(guardFile)) {
      const parsed = JSON.parse(readFileSync(guardFile, 'utf-8'));
      return Number.isInteger(parsed?.continuationCount) ? parsed.continuationCount : 0;
    }
  } catch {
    // ignore
  }
  return 0;
}

function maybePruneStaleFiles(dirPath) {
  try {
    if (!existsSync(dirPath)) return;
    const entries = readdirSync(dirPath);
    if (entries.length < 30) return;
    const now = Date.now();
    for (const name of entries) {
      const fullPath = join(dirPath, name);
      try {
        const st = statSync(fullPath);
        if (now - st.mtimeMs > STALE_STATE_TTL_MS) {
          rmSync(fullPath, { force: true });
        }
      } catch {
        // ignore concurrent unlink
      }
    }
  } catch {
    // ignore
  }
}

function isStopGuardEnabled(env, dataDir) {
  const raw = String(env.AGY_IDEA_STOP_GUARD || '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  if (raw === '1' || raw === 'true' || raw === 'on') return true;
  const cfgPath = join(dataDir, 'config.json');
  try {
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf-8'));
      if (cfg?.stopGuard === false) return false;
    }
  } catch {
    // ignore
  }
  return true;
}

export function extractLintErrorsFromToolResult(toolResult) {
  if (!toolResult || toolResult.isError) return null;

  const payloads = [];
  if (toolResult.structuredContent && typeof toolResult.structuredContent === 'object') {
    payloads.push(toolResult.structuredContent);
  }
  if (Array.isArray(toolResult.content)) {
    for (const item of toolResult.content) {
      if (item?.type === 'text' && typeof item.text === 'string') {
        const trimmed = item.text.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            payloads.push(JSON.parse(trimmed));
          } catch {
            // ignore non-JSON text
          }
        }
      }
    }
  }

  const errors = [];
  const seen = new Set();

  for (const data of payloads) {
    const fileItems = Array.isArray(data?.items)
      ? data.items
      : (Array.isArray(data) ? data : []);
    for (const fileItem of fileItems) {
      const filePath = String(fileItem?.filePath || fileItem?.file || '').trim();
      const problems = Array.isArray(fileItem?.problems) ? fileItem.problems : [];
      for (const prob of problems) {
        const sev = String(prob?.severity || 'ERROR').toUpperCase();
        if (sev !== 'ERROR') continue;
        const line = Number.isInteger(prob?.line) ? prob.line : 1;
        const col = Number.isInteger(prob?.column) ? prob.column : 1;
        const desc = String(prob?.description || prob?.message || 'Compilation error').replace(/\s+/g, ' ').trim();
        const key = `${filePath}:${line}:${col}:${desc}`;
        if (seen.has(key)) continue;
        seen.add(key);
        errors.push({ filePath, line, column: col, description: desc });
      }
    }
  }

  return errors;
}

export function formatStopContinuationReason(errors) {
  const shown = errors.slice(0, MAX_REPORTED_ERRORS);
  const lines = shown.map((e) => `- ${e.filePath}:${e.line}:${e.column} — ${e.description}`);
  if (errors.length > MAX_REPORTED_ERRORS) {
    lines.push(`- ... 以及另外 ${errors.length - MAX_REPORTED_ERRORS} 处编译错误`);
  }
  let body = lines.join('\n');
  if (body.length > MAX_REASON_CHARS) {
    body = `${body.slice(0, MAX_REASON_CHARS)}...`;
  }
  return (
    '[agy-idea] IntelliJ IDEA 检测到本轮修改存在编译错误（无需运行 mvn/gradle，请直接修复以下红线后再结束）：\n'
    + body
  );
}

export async function runHookEvent(eventName, payload = {}, { env = process.env } = {}) {
  const dataDir = resolveDataDir(env);
  const convId = String(payload?.conversationId || 'default').trim() || 'default';
  const safeKey = safeConversationKey(convId);
  const dirtyDir = join(dataDir, 'dirty');
  const dirtyLogFile = join(dirtyDir, `${safeKey}.jsonl`);
  const guardFile = join(dirtyDir, `${safeKey}.guard.json`);

  if (eventName === 'SessionStart') {
    recordActiveWorkspace(dataDir, payload);
    return {};
  }

  if (eventName === 'PostToolUse') {
    recordActiveWorkspace(dataDir, payload);
    if (payload?.error) {
      return {};
    }
    const toolName = String(payload?.toolCall?.name || '').trim();
    if (toolName && !EDIT_TOOL_NAMES.has(toolName)) {
      return {};
    }
    const rawPath = extractEditedFilePath(payload?.toolCall?.args);
    if (!rawPath || rawPath.includes('\0') || !isJvmSourceFile(rawPath)) {
      return {};
    }

    const resolvedAbs = resolveEditedAbsolutePath(rawPath, payload);
    if (!resolvedAbs) return {};

    mkdirSync(dirtyDir, { recursive: true, mode: 0o700 });
    const record = {
      path: resolvedAbs,
      workspacePaths: Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [],
      ts: Date.now(),
    };
    // Append-only JSONL guarantees zero lost updates across concurrent PostToolUse hook invocations
    appendFileSync(dirtyLogFile, `${JSON.stringify(record)}\n`, { encoding: 'utf-8', mode: 0o600 });
    maybePruneStaleFiles(dirtyDir);
    return {};
  }

  if (eventName === 'Stop') {
    const clearAll = () => {
      rmSync(dirtyLogFile, { force: true });
      rmSync(guardFile, { force: true });
    };

    if (!isStopGuardEnabled(env, dataDir)) {
      clearAll();
      return { decision: 'stop' };
    }

    // 1. Only gate normal turn completions (NO_TOOL_CALL)
    const termReason = String(payload?.terminationReason || 'NO_TOOL_CALL');
    if (termReason !== 'NO_TOOL_CALL') {
      clearAll();
      return { decision: 'stop' };
    }

    if (!existsSync(dirtyLogFile)) {
      if (!payload?.continuationActive) rmSync(guardFile, { force: true });
      return { decision: 'stop' };
    }

    const continuationActive = Boolean(payload?.continuationActive);
    const continuationCount = continuationActive ? loadContinuationCount(guardFile) : 0;

    // 2. Hard loop cap across consecutive forced continuations in the same user turn
    const maxContinuations = Math.max(1, Number.parseInt(String(env.AGY_IDEA_MAX_CONTINUATIONS || '2'), 10) || 2);
    if (continuationActive && continuationCount >= maxContinuations) {
      clearAll();
      return { decision: 'stop' };
    }

    // 3. Fast pass when no existing dirty JVM files remain
    const { files: loggedFiles, workspacePaths: loggedWs } = readDirtyLog(dirtyLogFile);
    const existingFiles = loggedFiles.filter((f) => {
      try {
        return existsSync(f) && statSync(f).isFile();
      } catch {
        return false;
      }
    });
    if (existingFiles.length === 0) {
      clearAll();
      return { decision: 'stop' };
    }

    // 4. Probe IDEA & run incremental in-memory lint_files grouped by project root
    const router = new IdeaBridgeRouter({
      env,
      dataDir,
      probeTimeoutMs: 260,
    });
    const wsRoots = Array.isArray(payload?.workspacePaths) && payload.workspacePaths.length > 0
      ? payload.workspacePaths
      : loggedWs;
    if (wsRoots.length > 0) {
      router.setUpstreamRoots(wsRoots);
    }

    const allErrors = [];
    try {
      const client = await router.ensureIdeaClient();
      if (!client) {
        clearAll();
        return { decision: 'stop' };
      }

      const filesByProject = new Map();
      for (const file of existingFiles) {
        const rootKey = inferProjectRootFromPath(file) || wsRoots[0] || '';
        if (!filesByProject.has(rootKey)) filesByProject.set(rootKey, []);
        filesByProject.get(rootKey).push(file);
      }

      const lintTimeout = Number.parseInt(String(env.AGY_IDEA_LINT_TIMEOUT_MS || '8000'), 10) || 8_000;
      for (const [, batchFiles] of filesByProject) {
        const lintRes = await router.callCuratedTool('idea_diagnostics', {
          files: batchFiles,
          min_severity: 'error',
          timeout: lintTimeout,
        });
        const batchErrors = extractLintErrorsFromToolResult(lintRes);
        if (batchErrors && batchErrors.length > 0) {
          allErrors.push(...batchErrors);
        }
      }
    } catch {
      clearAll();
      return { decision: 'stop' };
    } finally {
      await router.close().catch(() => {});
    }

    if (allErrors.length === 0) {
      clearAll();
      return { decision: 'stop' };
    }

    // 5. Found compilation errors — clear current dirty batch, persist incremented counter, and bounce back
    rmSync(dirtyLogFile, { force: true });
    atomicWriteJson(guardFile, {
      conversationId: convId,
      continuationCount: continuationCount + 1,
      updatedAt: Date.now(),
    });

    return {
      decision: 'continue',
      reason: formatStopContinuationReason(allErrors),
    };
  }

  return {};
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function getCliEventArg(argv = process.argv) {
  const idx = argv.indexOf('--event');
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : '';
}

async function cliMain() {
  const cliEvent = getCliEventArg();
  let payload = {};
  try {
    const raw = await readStdinText();
    payload = JSON.parse(raw || '{}');
  } catch {
    payload = {};
  }
  const eventName = cliEvent || payload?.hookEventName || '';
  try {
    const out = await runHookEvent(eventName, payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    const fallback = eventName === 'Stop' ? { decision: 'stop' } : {};
    process.stdout.write(`${JSON.stringify(fallback)}\n`);
  }
}

const isMain = process.argv[1] && canonicalizePath(process.argv[1]) === canonicalizePath(fileURLToPath(import.meta.url));
if (isMain) {
  cliMain();
}
