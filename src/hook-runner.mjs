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
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalizePath,
  inferProjectRootFromPath,
  pathsEqual,
  readPluginConfig,
  resolveDataDir,
  toPosixPath,
  toProjectRelativePath,
} from './discovery.mjs';

const JVM_SOURCE_EXTENSIONS = new Set(['.java', '.kt', '.kts', '.scala', '.groovy']);
const EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const AGY_FAST_APPLY_EDITS_TOOL = 'mcp_agy-fast_fast_apply_edits';
const AGY_FAST_SERVERS = new Set(['agy-fast_fast', 'fast']);
const IDEA_RENAME_TOOLS = new Set([
  'idea_rename_symbol',
  'mcp_agy-idea_idea_rename_symbol',
  'mcp_agy-idea_agy-idea_idea_rename_symbol',
]);
const AGY_IDEA_SERVERS = new Set(['agy-idea', 'agy-idea_agy-idea']);
const STALE_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const WORKSPACE_HINT_REFRESH_MS = 60 * 1000;
const MAX_REPORTED_ERRORS = 15;
const MAX_REASON_CHARS = 2400;

function atomicWriteJson(filePath, data) {
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(tmpFile, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmpFile, filePath);
    return true;
  } catch {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // ignore cleanup failure
    }
    return false;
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

function parseMaybeJson(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isTruthyFlag(val) {
  return val === true || val === 'true' || val === 1 || val === '1';
}

function expandHomePath(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2));
  return s;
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

function resolveExplicitBaseDir(rawBase, payload) {
  const expanded = expandHomePath(rawBase);
  if (!expanded || expanded.includes('\0')) return '';
  if (expanded.startsWith('file://')) return canonicalizePath(expanded);
  if (isAbsolute(expanded)) return resolve(expanded);
  const fallback =
    (Array.isArray(payload?.workspacePaths) && payload.workspacePaths.find((p) => typeof p === 'string' && p.trim()))
    || (typeof payload?.cwd === 'string' ? payload.cwd.trim() : '')
    || process.cwd();
  return resolve(fallback, expanded);
}

function resolveEditedAbsolutePaths(
  rawPath,
  payload,
  { explicitBase = '', preferWorkspace = false, allExisting = false } = {},
) {
  const expanded = expandHomePath(rawPath);
  if (!expanded || expanded.includes('\0')) return [];
  if (expanded.startsWith('file://') || isAbsolute(expanded)) {
    const canon = canonicalizePath(expanded);
    return canon ? [canon] : [];
  }
  if (explicitBase) {
    const canon = canonicalizePath(resolve(explicitBase, expanded));
    return canon ? [canon] : [];
  }
  const wsList = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd.trim() : '';
  const primaryBases = (preferWorkspace
    ? [...wsList, cwd, process.cwd()]
    : [cwd, ...wsList, process.cwd()]
  ).filter(Boolean);
  const inferredBases = primaryBases.map((b) => inferProjectRootFromPath(b)).filter(Boolean);
  const baseCandidates = [...new Set([...primaryBases, ...inferredBases])];

  const matches = [];
  const seen = new Set();
  for (const base of baseCandidates) {
    const candidate = resolve(base, expanded);
    if (existsSync(candidate)) {
      const canon = canonicalizePath(candidate);
      if (canon && !seen.has(canon)) {
        seen.add(canon);
        matches.push(canon);
        if (!allExisting) return matches;
      }
    }
  }
  if (matches.length > 0) return matches;
  const fallbackBase = baseCandidates[0] || process.cwd();
  const fallback = canonicalizePath(resolve(fallbackBase, expanded));
  return fallback ? [fallback] : [];
}

function resolveEditedAbsolutePath(rawPath, payload, options = {}) {
  return resolveEditedAbsolutePaths(rawPath, payload, options)[0] || '';
}

function resolveHookEditAction(rawToolName, rawArgs) {
  const toolName = String(rawToolName || '').trim();
  const argsObj = isPlainObject(rawArgs) ? rawArgs : {};

  if (!toolName || EDIT_TOOL_NAMES.has(toolName)) {
    return { kind: 'single', args: argsObj };
  }
  if (toolName === AGY_FAST_APPLY_EDITS_TOOL) {
    return { kind: 'apply_edits', args: argsObj };
  }
  if (IDEA_RENAME_TOOLS.has(toolName)) {
    return { kind: 'idea_rename', args: argsObj };
  }
  if (toolName === 'call_mcp_tool') {
    const server = String(argsObj.ServerName || '').trim();
    const mcpTool = String(argsObj.ToolName || '').trim();
    const inner = parseMaybeJson(argsObj.Arguments);
    const innerObj = isPlainObject(inner) ? inner : {};
    if (AGY_FAST_SERVERS.has(server) && mcpTool === 'apply_edits') {
      return { kind: 'apply_edits', args: innerObj };
    }
    if ((AGY_IDEA_SERVERS.has(server) || !server) && mcpTool === 'idea_rename_symbol') {
      return { kind: 'idea_rename', args: innerObj };
    }
  }
  return null;
}

function extractPostToolJvmPaths(action, payload) {
  if (action.kind === 'single') {
    const rawPath = extractEditedFilePath(action.args);
    if (!rawPath || rawPath.includes('\0') || !isJvmSourceFile(rawPath)) {
      return [];
    }
    const resolved = resolveEditedAbsolutePath(rawPath, payload);
    return resolved ? [resolved] : [];
  }

  if (action.kind === 'idea_rename') {
    const rawPath = String(
      action.args?.pathInProject ?? action.args?.filePath ?? action.args?.path ?? '',
    ).trim();
    if (!rawPath || rawPath.includes('\0') || !isJvmSourceFile(rawPath)) {
      return [];
    }
    const explicitBase = resolveExplicitBaseDir(action.args?.projectPath, payload);
    const resolvedPaths = resolveEditedAbsolutePaths(rawPath, payload, {
      explicitBase,
      preferWorkspace: true,
      allExisting: true,
    });
    if (resolvedPaths.length === 0) return [];
    const out = [...resolvedPaths];
    const symbolName = String(action.args?.symbolName || '').trim();
    const newName = String(action.args?.newName || '').trim();
    const ext = extname(resolvedPaths[0]);
    if (
      symbolName
      && newName
      && newName !== symbolName
      && /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(newName)
      && basename(resolvedPaths[0], ext) === symbolName
    ) {
      const expanded = expandHomePath(rawPath);
      const renamedPaths = !explicitBase && !expanded.startsWith('file://') && !isAbsolute(expanded)
        ? resolveEditedAbsolutePaths(join(dirname(expanded), `${newName}${ext}`), payload, {
            explicitBase,
            preferWorkspace: true,
            allExisting: true,
          })
        : resolvedPaths.map((p) => canonicalizePath(join(dirname(p), `${newName}${ext}`)));
      for (const renamedPath of renamedPaths) {
        if (renamedPath && !out.includes(renamedPath)) {
          out.push(renamedPath);
        }
      }
    }
    return out;
  }

  if (action.kind === 'apply_edits') {
    const rawEdits = parseMaybeJson(action.args?.edits);
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
      return [];
    }
    const explicitBase = resolveExplicitBaseDir(action.args?.cwd, payload);
    const seen = new Set();
    const out = [];
    for (const item of rawEdits) {
      if (!isPlainObject(item)) continue;
      const rawPath = String(item.path ?? item.Path ?? item.file_path ?? '').trim();
      if (!rawPath || rawPath.includes('\0') || !isJvmSourceFile(rawPath)) continue;
      const resolved = resolveEditedAbsolutePath(rawPath, payload, { explicitBase, preferWorkspace: true });
      if (resolved && !seen.has(resolved)) {
        seen.add(resolved);
        out.push(resolved);
      }
    }
    return out;
  }

  return [];
}

function recordActiveWorkspace(dataDir, safeKey, payload, extraPaths = []) {
  const workspacePaths = Array.isArray(payload?.workspacePaths)
    ? payload.workspacePaths.filter((p) => typeof p === 'string' && p.trim())
    : [];
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd.trim() : '';
  const implicitCandidates = [
    ...workspacePaths,
    ...(cwd ? [cwd] : []),
  ];
  const explicitJvmPaths = Array.isArray(extraPaths)
    ? extraPaths.filter((p) => typeof p === 'string' && p.trim())
    : [];
  if (implicitCandidates.length === 0 && explicitJvmPaths.length === 0) return;

  // Only record JVM/IDEA workspaces so concurrent Python/JS/docs sessions never pollute fallback hints
  const jvmRoots = [];
  const seen = new Set();
  const addRoot = (raw, { excludeNonJvmIdeaOnly }) => {
    const inferred = inferProjectRootFromPath(raw, { excludeNonJvmIdeaOnly });
    if (!inferred) return;
    const canon = canonicalizePath(inferred);
    if (canon && !seen.has(canon)) {
      seen.add(canon);
      jvmRoots.push(canon);
    }
  };
  for (const raw of implicitCandidates) {
    addRoot(raw, { excludeNonJvmIdeaOnly: true });
  }
  let confirmedJvm = false;
  for (const raw of explicitJvmPaths) {
    const before = jvmRoots.length;
    addRoot(raw, { excludeNonJvmIdeaOnly: false });
    if (jvmRoots.length > before) {
      confirmedJvm = true;
    }
  }
  if (jvmRoots.length === 0) return;

  const workspacesDir = join(dataDir, 'workspaces');
  const hintFile = join(workspacesDir, `${safeKey}.json`);
  const now = Date.now();
  try {
    if (existsSync(hintFile)) {
      const prev = JSON.parse(readFileSync(hintFile, 'utf-8'));
      const sameRoots = JSON.stringify(prev?.roots || []) === JSON.stringify(jvmRoots);
      const prevTs = Number(prev?.updatedAt || 0);
      if (sameRoots && Boolean(prev?.confirmedJvm) === confirmedJvm && prevTs > 0 && now - prevTs < WORKSPACE_HINT_REFRESH_MS) {
        return;
      }
    }
  } catch {
    // overwrite invalid hint file
  }
  atomicWriteJson(hintFile, {
    conversationId: String(payload?.conversationId || 'default'),
    roots: jvmRoots,
    ...(confirmedJvm ? { confirmedJvm: true } : {}),
    workspacePaths,
    cwd,
    updatedAt: now,
  });
  maybePruneStaleFiles(workspacesDir);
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

function loadGuardState(guardFile) {
  try {
    if (existsSync(guardFile)) {
      const parsed = JSON.parse(readFileSync(guardFile, 'utf-8'));
      const continuationCount = Number.isInteger(parsed?.continuationCount) ? parsed.continuationCount : 0;
      const pendingFiles = Array.isArray(parsed?.pendingFiles)
        ? parsed.pendingFiles.filter((f) => typeof f === 'string' && f.trim())
        : [];
      const workspacePaths = Array.isArray(parsed?.workspacePaths)
        ? parsed.workspacePaths.filter((p) => typeof p === 'string' && p.trim())
        : [];
      return { continuationCount, pendingFiles, workspacePaths };
    }
  } catch {
    // ignore
  }
  return { continuationCount: 0, pendingFiles: [], workspacePaths: [] };
}

function buildBatchFileCandidates(batchFiles, projectRoot) {
  return batchFiles.map((absPath) => ({
    absPath,
    posixAbs: toPosixPath(absPath),
    relPath: toProjectRelativePath(projectRoot, absPath),
  }));
}

function matchErrorPathToBatchFiles(rawPath, candidates, projectRoot) {
  const matched = [];
  if (!rawPath) return matched;
  if (rawPath.startsWith('file://') || isAbsolute(rawPath)) {
    for (const c of candidates) {
      if (pathsEqual(c.absPath, rawPath)) {
        matched.push(c.absPath);
      }
    }
    return matched;
  }
  const normErr = toPosixPath(rawPath).replace(/^\.\//, '');
  const resolvedFromRoot = projectRoot ? resolve(projectRoot, rawPath) : '';
  const errCmp = process.platform === 'win32' ? normErr.toLowerCase() : normErr;
  for (const c of candidates) {
    const relCmp = process.platform === 'win32' ? c.relPath.toLowerCase() : c.relPath;
    if ((resolvedFromRoot && pathsEqual(c.absPath, resolvedFromRoot)) || relCmp === errCmp) {
      matched.push(c.absPath);
    }
  }
  if (matched.length === 0) {
    for (const c of candidates) {
      const absCmp = process.platform === 'win32' ? c.posixAbs.toLowerCase() : c.posixAbs;
      if (absCmp.endsWith(`/${errCmp}`)) {
        matched.push(c.absPath);
      }
    }
  }
  return matched;
}

function qualifyBatchErrorsForDisplay(errors, batchFiles, projectRoot) {
  const candidates = buildBatchFileCandidates(batchFiles, projectRoot);
  return errors.map((err) => {
    const rawPath = String(err?.filePath || '').trim();
    if (rawPath && (rawPath.startsWith('file://') || isAbsolute(rawPath))) {
      return err;
    }
    const hits = matchErrorPathToBatchFiles(rawPath, candidates, projectRoot);
    if (hits.length === 1) {
      return { ...err, filePath: hits[0] };
    }
    if (rawPath && projectRoot) {
      return { ...err, filePath: resolve(projectRoot, rawPath) };
    }
    if (!rawPath && projectRoot) {
      return { ...err, filePath: projectRoot };
    }
    return err;
  });
}

function resolveErroredBatchFiles(batchFiles, batchErrors, projectRoot) {
  if (!Array.isArray(batchFiles) || batchFiles.length === 0 || !Array.isArray(batchErrors) || batchErrors.length === 0) {
    return [];
  }
  const matched = [];
  const seen = new Set();
  const addMatch = (f) => {
    if (f && !seen.has(f)) {
      seen.add(f);
      matched.push(f);
    }
  };

  const candidates = buildBatchFileCandidates(batchFiles, projectRoot);

  let hasUnmatchedError = false;
  for (const err of batchErrors) {
    const rawPath = String(err?.filePath || '').trim();
    const hits = matchErrorPathToBatchFiles(rawPath, candidates, projectRoot);
    if (hits.length === 0) {
      hasUnmatchedError = true;
    } else {
      for (const hit of hits) addMatch(hit);
    }
  }

  return hasUnmatchedError || matched.length === 0 ? [...batchFiles] : matched;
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
  const cfg = readPluginConfig(dataDir);
  if (cfg?.stopGuard === false) return false;
  return true;
}

function parseLintToolResult(toolResult) {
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
  const incompleteItems = [];
  const seenIncomplete = new Set();

  for (const data of payloads) {
    const fileItems = Array.isArray(data?.items)
      ? data.items
      : (Array.isArray(data) ? data : []);
    for (const fileItem of fileItems) {
      const filePath = String(fileItem?.filePath || fileItem?.file || '').trim();
      const timedOut = fileItem?.timedOut === true;
      const notAnalyzed = typeof fileItem?.notAnalyzedReason === 'string' && fileItem.notAnalyzedReason.trim().length > 0;
      if (timedOut || notAnalyzed) {
        const incompleteKey = filePath || '__unknown__';
        if (!seenIncomplete.has(incompleteKey)) {
          seenIncomplete.add(incompleteKey);
          incompleteItems.push({ filePath });
        }
      }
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

  return { errors, incompleteItems };
}

export function extractLintErrorsFromToolResult(toolResult) {
  const parsed = parseLintToolResult(toolResult);
  return parsed ? parsed.errors : null;
}

export function formatStopContinuationReason(errors) {
  const shown = errors.slice(0, MAX_REPORTED_ERRORS);
  const lines = shown.map((e) => `- ${e.filePath}:${e.line}:${e.column}: ${e.description}`);
  if (errors.length > MAX_REPORTED_ERRORS) {
    lines.push(`- ... and ${errors.length - MAX_REPORTED_ERRORS} more compilation error(s)`);
  }
  let body = lines.join('\n');
  if (body.length > MAX_REASON_CHARS) {
    body = `${body.slice(0, MAX_REASON_CHARS)}...`;
  }
  return (
    '[agy-idea] IntelliJ IDEA detected compilation errors in your edited JVM files (no mvn/gradle needed; fix these before finishing):\n'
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
    recordActiveWorkspace(dataDir, safeKey, payload);
    return {};
  }

  if (eventName === 'PostToolUse') {
    const action = resolveHookEditAction(payload?.toolCall?.name, payload?.toolCall?.args);
    if (!action) {
      return {};
    }
    if (action.kind === 'apply_edits' && isTruthyFlag(action.args?.dryRun)) {
      return {};
    }

    const editedPaths = extractPostToolJvmPaths(action, payload);
    recordActiveWorkspace(dataDir, safeKey, payload, editedPaths);

    if (payload?.error) {
      const errText = String(payload.error);
      const allowPartialWrite =
        action.kind === 'apply_edits'
        && !/\b0 files modified\b/i.test(errText)
        && (isTruthyFlag(action.args?.bestEffort) || Boolean(String(action.args?.verify || '').trim()));
      if (!allowPartialWrite) {
        return {};
      }
    }

    if (editedPaths.length === 0) {
      return {};
    }

    mkdirSync(dirtyDir, { recursive: true, mode: 0o700 });
    const wsPaths = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
    const now = Date.now();
    const lines = editedPaths.map((p) => JSON.stringify({
      path: p,
      workspacePaths: wsPaths,
      ts: now,
    }));
    // Append-only JSONL guarantees zero lost updates across concurrent PostToolUse hook invocations
    appendFileSync(dirtyLogFile, `${lines.join('\n')}\n`, { encoding: 'utf-8', mode: 0o600 });
    maybePruneStaleFiles(dirtyDir);
    return {};
  }

  if (eventName === 'Stop') {
    // Keep long read-only JVM sessions alive past the workspace TTL (throttled to once per 60s)
    recordActiveWorkspace(dataDir, safeKey, payload);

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

    const continuationActive = Boolean(payload?.continuationActive || payload?.stop_hook_active);
    const guardState = continuationActive
      ? loadGuardState(guardFile)
      : { continuationCount: 0, pendingFiles: [], workspacePaths: [] };
    const continuationCount = guardState.continuationCount;
    const carriedFiles = guardState.pendingFiles;

    // 2. Hard loop cap across consecutive forced continuations in the same user turn
    const maxContinuations = Math.max(1, Number.parseInt(String(env.AGY_IDEA_MAX_CONTINUATIONS || '2'), 10) || 2);
    if (continuationActive && continuationCount >= maxContinuations) {
      clearAll();
      return { decision: 'stop' };
    }

    const hasDirtyLog = existsSync(dirtyLogFile);
    if (!hasDirtyLog && carriedFiles.length === 0) {
      if (!continuationActive) rmSync(guardFile, { force: true });
      return { decision: 'stop' };
    }

    // 3. Fast pass when no existing dirty or previously-errored JVM files remain
    const { files: loggedFiles, workspacePaths: loggedWs } = hasDirtyLog
      ? readDirtyLog(dirtyLogFile)
      : { files: [], workspacePaths: [] };
    const combinedFiles = [...new Set([...carriedFiles, ...loggedFiles])];
    const existingFiles = combinedFiles.filter((f) => {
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

    // 4. Lazy-load bridge only when dirty JVM files exist, probe IDEA & lint within total Stop time budget
    const totalBudgetMs = Math.max(
      2_000,
      Number.parseInt(String(env.AGY_IDEA_STOP_BUDGET_MS || '12000'), 10) || 12_000,
    );
    const deadlineMs = Date.now() + totalBudgetMs;
    const allErrors = [];
    const unresolvedFiles = [];
    const wsRoots = Array.isArray(payload?.workspacePaths) && payload.workspacePaths.length > 0
      ? payload.workspacePaths
      : (loggedWs.length > 0 ? loggedWs : guardState.workspacePaths);
    let router = null;
    try {
      const { IdeaBridgeRouter } = await import('./mcp-bridge.mjs');
      router = new IdeaBridgeRouter({
        env,
        dataDir,
        probeTimeoutMs: 260,
      });
      if (wsRoots.length > 0) {
        router.setUpstreamRoots(wsRoots);
      }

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

      const baseLintTimeout = Math.max(
        1_000,
        Number.parseInt(String(env.AGY_IDEA_LINT_TIMEOUT_MS || '8000'), 10) || 8_000,
      );
      const projectBatches = [...filesByProject.entries()];
      for (let i = 0; i < projectBatches.length; i++) {
        const [rootKey, batchFiles] = projectBatches[i];
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs < 800) {
          for (let j = i; j < projectBatches.length; j++) {
            unresolvedFiles.push(...projectBatches[j][1]);
          }
          break;
        }
        const batchTimeout = Math.min(baseLintTimeout, Math.max(1_000, remainingMs - 400));
        const lintRes = await router.callCuratedTool(
          'idea_diagnostics',
          {
            files: batchFiles,
            min_severity: 'error',
            timeout: batchTimeout,
          },
          { deadlineMs },
        );
        const parsedBatch = parseLintToolResult(lintRes);
        if (parsedBatch === null) {
          unresolvedFiles.push(...batchFiles);
        } else {
          if (parsedBatch.errors.length > 0) {
            const reportedErrors = projectBatches.length > 1
              ? qualifyBatchErrorsForDisplay(parsedBatch.errors, batchFiles, rootKey)
              : parsedBatch.errors;
            allErrors.push(...reportedErrors);
          }
          const unresolvedEntries = [...parsedBatch.errors, ...parsedBatch.incompleteItems];
          if (unresolvedEntries.length > 0) {
            unresolvedFiles.push(...resolveErroredBatchFiles(batchFiles, unresolvedEntries, rootKey));
          }
        }
      }
    } catch {
      clearAll();
      return { decision: 'stop' };
    } finally {
      if (router) {
        await router.close().catch(() => {});
      }
    }

    if (allErrors.length === 0) {
      clearAll();
      return { decision: 'stop' };
    }

    // 5. Found compilation errors — persist incremented counter + still-failing files, clear dirty log, and bounce back.
    // Fail-open if guardFile cannot be persisted so we never bypass the anti-infinite-loop cap.
    rmSync(dirtyLogFile, { force: true });
    const guardSaved = atomicWriteJson(guardFile, {
      conversationId: convId,
      continuationCount: continuationCount + 1,
      pendingFiles: [...new Set(unresolvedFiles)],
      workspacePaths: wsRoots,
      updatedAt: Date.now(),
    });
    if (!guardSaved) {
      return { decision: 'stop' };
    }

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

const isMain = Boolean(process.argv[1] && pathsEqual(process.argv[1], fileURLToPath(import.meta.url)));
if (isMain) {
  cliMain();
}
