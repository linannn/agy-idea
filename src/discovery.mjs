import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BASE_MCP_PORT = 64342;
export const ACTIVE_WORKSPACE_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_CANDIDATE_PORTS = [
  64342,
  64362,
  64382,
  64402,
  64343,
  64344,
  64363,
];

const JVM_BUILD_MARKERS = [
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
];

const PROJECT_MARKERS = [
  '.idea',
  ...JVM_BUILD_MARKERS,
];

const NON_JVM_PROJECT_MARKERS = [
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'requirements.txt',
  'Pipfile',
  'package.json',
  'go.mod',
  'Cargo.toml',
  'CMakeLists.txt',
  'composer.json',
  'Gemfile',
];

const IDE_PREFIX_PRIORITY = [
  'IntelliJIdea',
  'IdeaIC',
  'AndroidStudio',
  'Kotlin',
  'PyCharm',
  'GoLand',
  'WebStorm',
  'CLion',
  'RustRover',
  'PhpStorm',
  'RubyMine',
  'Rider',
  'DataGrip',
];

const realpathNative = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
const pluginConfigCache = new Map();

export function readPluginConfig(dataDir = resolveDataDir()) {
  const cfgPath = join(dataDir, 'config.json');
  try {
    const st = statSync(cfgPath);
    const cached = pluginConfigCache.get(cfgPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.data;
    }
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    const data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    if (pluginConfigCache.size >= 32) {
      pluginConfigCache.clear();
    }
    pluginConfigCache.set(cfgPath, { mtimeMs: st.mtimeMs, size: st.size, data });
    return data;
  } catch {
    pluginConfigCache.delete(cfgPath);
    return {};
  }
}

export function resolveDataDir(env = process.env) {
  const raw = (env.PLUGIN_DATA || '').trim();
  if (raw && !raw.includes('${')) {
    return resolve(raw);
  }
  if (process.platform === 'win32') {
    const base = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, 'agy-idea');
  }
  const cacheHome = env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(cacheHome, 'agy-idea');
}

export function canonicalizePath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  let cleaned = targetPath.trim();
  if (!cleaned) return '';
  if (cleaned.startsWith('file://')) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      try {
        const u = new URL(cleaned);
        cleaned = decodeURIComponent(u.pathname);
        if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(cleaned)) {
          cleaned = cleaned.slice(1);
        }
      } catch {
        cleaned = cleaned.replace(/^file:\/\//, '');
      }
    }
  }
  const abs = resolve(cleaned);
  if (existsSync(abs)) {
    try {
      return realpathNative(abs);
    } catch {
      return abs;
    }
  }
  const tail = [];
  let cur = abs;
  while (cur !== dirname(cur) && !existsSync(cur)) {
    const base = basename(cur);
    if (base) tail.unshift(base);
    cur = dirname(cur);
  }
  let baseReal = cur;
  if (existsSync(cur)) {
    try {
      baseReal = realpathNative(cur);
    } catch {
      baseReal = cur;
    }
  }
  return tail.length ? join(baseReal, ...tail) : baseReal;
}

export function normalizePathForCompare(targetPath) {
  const canon = canonicalizePath(targetPath);
  if (!canon) return '';
  return process.platform === 'win32' ? canon.toLowerCase() : canon;
}

export function pathsEqual(a, b) {
  const na = normalizePathForCompare(a);
  const nb = normalizePathForCompare(b);
  return Boolean(na && nb && na === nb);
}

export function toPosixPath(p) {
  return String(p || '').split(sep).join(posix.sep).replace(/\\/g, '/');
}

export function isVirtualIdePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const trimmed = filePath.trim();
  return /^(jar|jrt|zip):\/\//i.test(trimmed) || /\.(jar|zip)![/\\]/i.test(trimmed);
}

export function isSubpathOrEqual(parentPath, childPath) {
  const canonParent = canonicalizePath(parentPath);
  const canonChild = canonicalizePath(childPath);
  if (!canonParent || !canonChild) return false;
  if (normalizePathForCompare(canonParent) === normalizePathForCompare(canonChild)) return true;
  const rel = relative(canonParent, canonChild);
  if (rel === '') return true;
  return Boolean(rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel));
}

export function toProjectRelativePath(projectRoot, filePath, relativeBase = '') {
  if (!filePath || typeof filePath !== 'string') return filePath;
  const trimmed = filePath.trim();
  if (!trimmed || isVirtualIdePath(trimmed)) return trimmed;

  const normalizedInput = trimmed.startsWith('file://') ? canonicalizePath(trimmed) : trimmed;
  if (!isAbsolute(normalizedInput)) {
    const relPosix = toPosixPath(normalizedInput).replace(/^\.\//, '');
    const baseRoot = typeof relativeBase === 'string' ? relativeBase : (relativeBase?.root || '');
    const implicitBase = typeof relativeBase === 'object' && relativeBase?.implicit === true;
    if (baseRoot && projectRoot && !pathsEqual(baseRoot, projectRoot)) {
      const anchored = canonicalizePath(resolve(baseRoot, relPosix));
      if (anchored && isSubpathOrEqual(projectRoot, anchored)) {
        if (implicitBase && !existsSync(anchored)) {
          const directCandidate = canonicalizePath(resolve(projectRoot, relPosix));
          if (directCandidate && isSubpathOrEqual(projectRoot, directCandidate) && existsSync(directCandidate)) {
            return relPosix;
          }
        }
        return toProjectRelativePath(projectRoot, anchored);
      }
    }
    return relPosix;
  }
  if (!projectRoot) {
    return toPosixPath(normalizedInput);
  }
  const canonRoot = canonicalizePath(projectRoot);
  const canonTarget = canonicalizePath(normalizedInput);
  if (!canonRoot || !canonTarget) return toPosixPath(normalizedInput);
  if (normalizePathForCompare(canonRoot) === normalizePathForCompare(canonTarget)) return '.';

  const rel = relative(canonRoot, canonTarget);
  if (rel === '') return '.';
  if (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel)) {
    return toPosixPath(rel);
  }
  return toPosixPath(normalizedInput);
}

function hasJvmBuildMarker(dir) {
  return JVM_BUILD_MARKERS.some((m) => existsSync(join(dir, m)));
}

function hasNonJvmProjectMarker(dir) {
  return NON_JVM_PROJECT_MARKERS.some((m) => existsSync(join(dir, m)));
}

/**
 * Walks upward from a file/directory path to locate the nearest JVM/IDEA project root.
 * Prefers `.idea` directory if present in ancestors; otherwise uses the outermost settings.gradle(.kts)
 * or nearest pom.xml / build.gradle(.kts). Stops before inspecting the user's home directory root.
 * When `excludeNonJvmIdeaOnly` is true, directories with `.idea` + non-JVM markers (e.g. PyCharm `pyproject.toml`)
 * and no JVM build files are ignored so implicit session hints do not pollute Java routing.
 */
export function inferProjectRootFromPath(targetPath, { excludeNonJvmIdeaOnly = false } = {}) {
  if (!targetPath || isVirtualIdePath(targetPath)) return '';
  const canon = canonicalizePath(targetPath);
  if (!canon) return '';

  const homeCmp = normalizePathForCompare(homedir());
  let cur = canon;
  let ideaDirMatch = '';
  let settingsMatch = '';
  let buildMatch = '';

  for (let depth = 0; depth < 25; depth++) {
    if (homeCmp && normalizePathForCompare(cur) === homeCmp) {
      break;
    }
    if (existsSync(join(cur, '.idea'))) {
      if (excludeNonJvmIdeaOnly && !hasJvmBuildMarker(cur) && hasNonJvmProjectMarker(cur)) {
        break;
      }
      ideaDirMatch = cur;
      break;
    }
    if (existsSync(join(cur, 'settings.gradle')) || existsSync(join(cur, 'settings.gradle.kts'))) {
      settingsMatch = cur;
    }
    if (!buildMatch && PROJECT_MARKERS.some((m) => existsSync(join(cur, m)))) {
      buildMatch = cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return ideaDirMatch || settingsMatch || buildMatch || '';
}

/**
 * Matches a target file or workspace directory against IDEA's reported open project paths.
 * Prefers the deepest open project containing targetPath, or an open project nested inside workspacePath.
 */
export function matchOpenProjectRoot(openProjectPaths, candidates = []) {
  if (!Array.isArray(openProjectPaths) || openProjectPaths.length === 0) return '';
  const canonProjects = openProjectPaths
    .map((p) => ({ raw: p, canon: canonicalizePath(p) }))
    .filter((p) => p.canon);
  if (canonProjects.length === 0) return '';

  const validCandidates = candidates.map((c) => canonicalizePath(c)).filter(Boolean);

  // 1. Exact or ancestor match (candidate is inside openProject): prefer deepest (longest) openProject
  for (const cand of validCandidates) {
    const containing = canonProjects
      .filter((proj) => isSubpathOrEqual(proj.canon, cand))
      .sort((a, b) => b.canon.length - a.canon.length);
    if (containing.length > 0) {
      return containing[0].canon;
    }
  }

  // 2. Reverse containment (openProject is a submodule inside workspace root): if unambiguous (1 match), use it
  for (const cand of validCandidates) {
    const nested = canonProjects.filter((proj) => isSubpathOrEqual(cand, proj.canon));
    if (nested.length === 1) {
      return nested[0].canon;
    }
  }

  return '';
}

/**
 * Returns all distinct open project roots matched by any candidate path.
 * Used to detect multi-session ambiguity when several active JVM workspaces are open concurrently.
 */
export function matchOpenProjectRoots(openProjectPaths, candidates = []) {
  if (!Array.isArray(openProjectPaths) || openProjectPaths.length === 0) return [];
  const canonProjects = openProjectPaths
    .map((p) => ({ raw: p, canon: canonicalizePath(p) }))
    .filter((p) => p.canon);
  if (canonProjects.length === 0) return [];

  const validCandidates = [...new Set(candidates.map((c) => canonicalizePath(c)).filter(Boolean))];
  const matched = [];
  const seen = new Set();
  const addMatch = (canon) => {
    if (canon && !seen.has(canon)) {
      seen.add(canon);
      matched.push(canon);
    }
  };

  for (const cand of validCandidates) {
    const containing = canonProjects
      .filter((proj) => isSubpathOrEqual(proj.canon, cand))
      .sort((a, b) => b.canon.length - a.canon.length);
    if (containing.length > 0) {
      addMatch(containing[0].canon);
      continue;
    }
    const nested = canonProjects.filter((proj) => isSubpathOrEqual(cand, proj.canon));
    for (const proj of nested) {
      addMatch(proj.canon);
    }
  }

  return matched;
}

/**
 * Extracts `OpenProjects` paths from IDEA's `noSuitableProjectError` structuredContent or message text.
 */
export function extractOpenProjectsFromError(toolResultOrError) {
  const paths = [];
  const collect = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj.projects)) {
      for (const item of obj.projects) {
        if (typeof item === 'string' && item.trim()) paths.push(item.trim());
        else if (item && typeof item.path === 'string' && item.path.trim()) paths.push(item.path.trim());
      }
    }
  };

  if (toolResultOrError && typeof toolResultOrError === 'object') {
    collect(toolResultOrError.structuredContent);
    collect(toolResultOrError.data);
    const texts = [];
    if (typeof toolResultOrError.message === 'string') texts.push(toolResultOrError.message);
    if (Array.isArray(toolResultOrError.content)) {
      for (const block of toolResultOrError.content) {
        if (block && typeof block.text === 'string') texts.push(block.text);
      }
    }
    for (const text of texts) {
      const idx = text.indexOf('{"projects"');
      if (idx >= 0) {
        const endIdx = text.lastIndexOf('}');
        const slice = endIdx >= idx ? text.slice(idx, endIdx + 1) : text.slice(idx);
        try {
          collect(JSON.parse(slice));
        } catch {
          // Fallback regex extraction for {"projects":[{"path":"..."}]}
          const re = /"path"\s*:\s*"((?:\\.|[^"\\])*)"/g;
          let m;
          while ((m = re.exec(slice)) !== null) {
            try {
              paths.push(JSON.parse(`"${m[1]}"`));
            } catch {
              paths.push(m[1]);
            }
          }
        }
      }
    }
  }
  return [...new Set(paths)];
}

export function isNoSuitableProjectError(toolResultOrError) {
  if (toolResultOrError && typeof toolResultOrError === 'object') {
    if (
      Array.isArray(toolResultOrError.structuredContent?.projects)
      || Array.isArray(toolResultOrError.data?.projects)
    ) {
      return true;
    }
  }
  const texts = [];
  if (typeof toolResultOrError === 'string') texts.push(toolResultOrError);
  else if (toolResultOrError && typeof toolResultOrError === 'object') {
    if (typeof toolResultOrError.message === 'string') texts.push(toolResultOrError.message);
    if (Array.isArray(toolResultOrError.content)) {
      for (const b of toolResultOrError.content) {
        if (b && typeof b.text === 'string') texts.push(b.text);
      }
    }
  }
  const combined = texts.join('\n');
  return (
    combined.includes('Unable to determine the target project')
    || combined.includes('No exact project is specified')
    || combined.includes('No suitable project')
    || combined.includes('project directory cannot be determined')
    || (combined.includes('projectPath') && combined.includes('"projects"'))
  );
}

export function getJetBrainsConfigBaseDirs(env = process.env) {
  if (env.AGY_JETBRAINS_CONFIG_DIR) {
    return [resolve(env.AGY_JETBRAINS_CONFIG_DIR)];
  }
  const dirs = [];
  if (process.platform === 'darwin') {
    dirs.push(join(homedir(), 'Library', 'Application Support', 'JetBrains'));
  } else if (process.platform === 'win32') {
    const appData = env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    dirs.push(join(appData, 'JetBrains'));
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME || join(homedir(), '.config');
    dirs.push(join(xdgConfig, 'JetBrains'));
  }
  return dirs;
}

export function parseMcpServerXml(xmlContent) {
  if (!xmlContent || typeof xmlContent !== 'string') {
    return { enabled: null, port: null, braveMode: null };
  }
  const result = { enabled: null, port: null, braveMode: null };
  const optionRegex = /<option\b([^>]*?)\/?>/gi;
  let match;
  while ((match = optionRegex.exec(xmlContent)) !== null) {
    const attrs = match[1];
    const nameMatch = /\bname\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const valMatch = /\bvalue\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (!nameMatch || !valMatch) continue;
    const name = nameMatch[1];
    const val = valMatch[1];
    if (name === 'enableMcpServer') {
      result.enabled = val === 'true';
    } else if (name === 'mcpServerPort') {
      const p = Number.parseInt(val, 10);
      if (Number.isInteger(p) && p > 0 && p <= 65535) {
        result.port = p;
      }
    } else if (name === 'enableBraveMode') {
      result.braveMode = val === 'true';
    }
  }
  return result;
}

function scoreIdeDirName(dirName) {
  for (let i = 0; i < IDE_PREFIX_PRIORITY.length; i++) {
    const prefix = IDE_PREFIX_PRIORITY[i];
    if (dirName.startsWith(prefix)) {
      const verStr = dirName.slice(prefix.length);
      const verNum = Number.parseFloat(verStr) || 0;
      return (IDE_PREFIX_PRIORITY.length - i) * 10000 + verNum;
    }
  }
  return 0;
}

function listSortedIdeDirs(baseDir) {
  if (!existsSync(baseDir)) return [];
  try {
    return readdirSync(baseDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => scoreIdeDirName(b) - scoreIdeDirName(a));
  } catch {
    return [];
  }
}

export function isLoopbackHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) {
    return host.split('.').every((part) => Number(part) <= 255);
  }
  return false;
}

export function validateStreamUrl(rawUrl, { env = process.env, allowRemote = false } = {}) {
  const text = String(rawUrl || '').trim();
  if (!text) {
    throw new Error('Empty IDEA MCP stream URL');
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(`Invalid IDEA MCP stream URL: ${text}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported IDEA MCP stream URL protocol "${parsed.protocol}"`);
  }
  const remoteAllowed = Boolean(allowRemote)
    || /^(1|true|yes|on)$/i.test(String(env?.AGY_IDEA_ALLOW_REMOTE || '').trim());
  if (!remoteAllowed && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      `Refusing non-loopback IDEA MCP URL "${parsed.origin}" (set AGY_IDEA_ALLOW_REMOTE=1 to opt in)`,
    );
  }
  return parsed;
}

export function scanConfiguredMcpPorts(env = process.env) {
  const configuredPorts = [];

  for (const baseDir of getJetBrainsConfigBaseDirs(env)) {
    for (const dirName of listSortedIdeDirs(baseDir)) {
      if (scoreIdeDirName(dirName) === 0) continue;
      const xmlPath = join(baseDir, dirName, 'options', 'mcpServer.xml');
      if (!existsSync(xmlPath)) continue;
      try {
        const parsed = parseMcpServerXml(readFileSync(xmlPath, 'utf-8'));
        const port = parsed.port || BASE_MCP_PORT;
        if (parsed.enabled !== false && !configuredPorts.includes(port)) {
          configuredPorts.push(port);
        }
      } catch {
        // Ignore unreadable config files
      }
    }
  }

  return { configuredPorts };
}

export function getCandidateStreamUrls(env = process.env) {
  const explicitUrl = (env.AGY_IDEA_MCP_URL || '').trim();
  if (explicitUrl) {
    try {
      return [validateStreamUrl(explicitUrl, { env }).href];
    } catch {
      return [];
    }
  }

  const ports = [];
  const addPort = (p) => {
    const n = Number.parseInt(String(p), 10);
    if (Number.isInteger(n) && n > 0 && n <= 65535 && !ports.includes(n)) {
      ports.push(n);
    }
  };

  if (env.AGY_IDEA_PORTS) {
    for (const part of env.AGY_IDEA_PORTS.split(',')) {
      addPort(part.trim());
    }
    return ports.map((port) => `http://127.0.0.1:${port}/stream`);
  }

  const { configuredPorts } = scanConfiguredMcpPorts(env);
  for (const p of configuredPorts) addPort(p);
  for (const p of DEFAULT_CANDIDATE_PORTS) addPort(p);

  return ports.map((port) => `http://127.0.0.1:${port}/stream`);
}

export function findDisabledMcpPlugins(env = process.env) {
  const found = [];
  for (const baseDir of getJetBrainsConfigBaseDirs(env)) {
    for (const dirName of listSortedIdeDirs(baseDir)) {
      if (!dirName.startsWith('IntelliJIdea') && !dirName.startsWith('IdeaIC')) continue;
      const disabledFile = join(baseDir, dirName, 'disabled_plugins.txt');
      if (!existsSync(disabledFile)) break;
      try {
        const lines = readFileSync(disabledFile, 'utf-8')
          .split(/\r?\n/)
          .map((l) => l.trim());
        if (lines.includes('com.intellij.mcpServer')) {
          found.push(`${dirName}: com.intellij.mcpServer`);
        }
      } catch {
        // ignore
      }
      break; // Only inspect newest IntelliJ config dir
    }
  }
  return found;
}

function extractJvmRootsFromRecord(record) {
  const roots = [];
  const seen = new Set();
  const addRoots = (paths, { excludeNonJvmIdeaOnly }) => {
    for (const p of paths) {
      if (typeof p !== 'string' || !p.trim()) continue;
      const inferred = inferProjectRootFromPath(p, { excludeNonJvmIdeaOnly });
      if (!inferred) continue;
      const canon = canonicalizePath(inferred);
      if (canon && !seen.has(canon)) {
        seen.add(canon);
        roots.push(canon);
      }
    }
  };
  if (Array.isArray(record?.roots)) {
    addRoots(record.roots, { excludeNonJvmIdeaOnly: record?.confirmedJvm !== true });
  }
  const fallbackPaths = [];
  if (Array.isArray(record?.workspacePaths)) {
    fallbackPaths.push(...record.workspacePaths);
  }
  if (typeof record?.cwd === 'string' && record.cwd.trim()) {
    fallbackPaths.push(record.cwd.trim());
  }
  addRoots(fallbackPaths, { excludeNonJvmIdeaOnly: true });
  return roots;
}

function resolveRecordTimestamp(filePath, parsed) {
  const raw = Number(parsed?.updatedAt);
  if (Number.isFinite(raw) && raw > 0) return raw;
  try {
    const mtime = statSync(filePath).mtimeMs;
    return Number.isFinite(mtime) && mtime > 0 ? mtime : 0;
  } catch {
    return 0;
  }
}

export function loadActiveWorkspaceHints(
  dataDir = resolveDataDir(),
  { ttlMs = ACTIVE_WORKSPACE_TTL_MS, now = Date.now() } = {},
) {
  const sessions = [];
  const workspacesDir = join(dataDir, 'workspaces');

  if (existsSync(workspacesDir)) {
    let entries = [];
    try {
      entries = readdirSync(workspacesDir).filter((name) => name.endsWith('.json'));
    } catch {
      entries = [];
    }
    for (const name of entries) {
      try {
        const fullPath = join(workspacesDir, name);
        const parsed = JSON.parse(readFileSync(fullPath, 'utf-8'));
        const updatedAt = resolveRecordTimestamp(fullPath, parsed);
        if (ttlMs > 0 && (updatedAt <= 0 || now - updatedAt > ttlMs)) continue;
        const roots = extractJvmRootsFromRecord(parsed);
        if (roots.length > 0) {
          sessions.push({
            conversationKey: name.slice(0, -5),
            roots,
            updatedAt,
          });
        }
      } catch {
        // ignore unreadable/partial session hint file
      }
    }
  }

  if (sessions.length === 0) {
    // Backward-compatible fallback for legacy single-file active-workspace.json (JVM repos only)
    const legacyFile = join(dataDir, 'active-workspace.json');
    try {
      if (existsSync(legacyFile)) {
        const parsed = JSON.parse(readFileSync(legacyFile, 'utf-8'));
        const updatedAt = resolveRecordTimestamp(legacyFile, parsed);
        if (!(ttlMs > 0 && (updatedAt <= 0 || now - updatedAt > ttlMs))) {
          const roots = extractJvmRootsFromRecord(parsed);
          if (roots.length > 0) {
            sessions.push({
              conversationKey: 'legacy',
              roots,
              updatedAt,
            });
          }
        }
      }
    } catch {
      // ignore invalid legacy hint file
    }
  }

  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  const allRoots = [];
  const seen = new Set();
  for (const s of sessions) {
    for (const r of s.roots) {
      if (!seen.has(r)) {
        seen.add(r);
        allRoots.push(r);
      }
    }
  }
  return { sessions, allRoots };
}
