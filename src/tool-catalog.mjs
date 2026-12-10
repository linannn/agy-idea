import { isAbsolute } from 'node:path';
import {
  inferProjectRootFromPath,
  isVirtualIdePath,
  readPluginConfig,
  resolveDataDir,
  toProjectRelativePath,
} from './discovery.mjs';

/**
 * Upstream IDEA tools that MUST NEVER be exposed or invoked through agy-idea,
 * protecting Antigravity's native edit permission flow, Agy Diff tracking, and context budget.
 */
export const BLOCKED_UPSTREAM_TOOLS = new Set([
  // File mutation / patch tools (must stay on native edit_file / write_file for Agy Diff)
  'apply_patch',
  'create_new_file',
  // Terminal / VCS / slow text traversal tools (native Agy tools are faster and safer)
  'execute_terminal_command',
  'list_directory_tree',
  'search_text',
  'search_regex',
  'search_file',
  'git_status',
  'get_repositories',
  // Internal / debug test harnesses
  'simulate_progress',
  'execute_tool',
]);

const PROJECT_PATH_PROP = {
  type: 'string',
  description: 'IntelliJ project root path. Pass explicitly whenever known (especially in Hub / multi-session or multi-project IDEA).',
};

export const DEFAULT_SINGLE_READ_LIMIT = 800;
export const DEFAULT_BATCH_READ_LIMIT = 250;
export const MAX_SEQUENTIAL_READ_LIMIT = 2500;
export const MAX_BATCH_READ_FILES = 10;
export const MAX_BATCH_SEARCH_QUERIES = 15;
const SINGLE_READ_MAX_CHARS = 46_000;
const BATCH_READ_MAX_CHARS = 42_000;
const BATCH_SEARCH_MAX_CHARS = 32_000;

function extractToolText(res) {
  if (!res || !Array.isArray(res.content)) return '';
  return res.content
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
}

/**
 * Converts IntelliJ IDEA's head+tail truncated `read_file` output (`L<n>: ...`) into an exact
 * sequential slice starting at `requestedOffset` with accurate total-line and `nextOffset` metadata.
 */
export function sliceIdeaNumberedReadResult(
  rawText,
  { requestedLimit = DEFAULT_SINGLE_READ_LIMIT, maxChars = SINGLE_READ_MAX_CHARS } = {},
) {
  if (typeof rawText !== 'string' || !rawText) {
    return {
      text: rawText || '',
      isNumbered: false,
      shownStart: 0,
      shownEnd: 0,
      totalLines: 0,
      reachedEof: true,
      hitCharBudget: false,
      sawUpstreamTruncation: false,
    };
  }

  const normalized = rawText.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const firstMatch = /^L(\d+):/.exec(lines[0] || '');
  if (!firstMatch) {
    if (maxChars > 0 && normalized.length > maxChars) {
      return {
        text: `${normalized.slice(0, maxChars)}\n[agy-idea] Output truncated at ${maxChars} chars.`,
        isNumbered: false,
        shownStart: 0,
        shownEnd: 0,
        totalLines: 0,
        reachedEof: false,
        hitCharBudget: true,
        sawUpstreamTruncation: false,
      };
    }
    return {
      text: rawText,
      isNumbered: false,
      shownStart: 0,
      shownEnd: 0,
      totalLines: 0,
      reachedEof: true,
      hitCharBudget: false,
      sawUpstreamTruncation: false,
    };
  }

  const firstLine = Number(firstMatch[1]);
  let lastLineNum = firstLine;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^L(\d+):/.exec(lines[i]);
    if (m) {
      lastLineNum = Number(m[1]);
      break;
    }
  }

  const headLines = [];
  let expectedLine = firstLine;
  let sawUpstreamTruncation = false;
  for (let i = 0; i < lines.length; i++) {
    const m = /^L(\d+):/.exec(lines[i]);
    if (!m || Number(m[1]) !== expectedLine) {
      sawUpstreamTruncation = true;
      break;
    }
    headLines.push(lines[i]);
    expectedLine++;
  }

  const effectiveLimit = Number.isInteger(requestedLimit) && requestedLimit > 0
    ? requestedLimit
    : headLines.length;
  const lineCap = Math.min(headLines.length, effectiveLimit);
  const kept = [];
  let usedChars = 0;
  let hitCharBudget = false;
  let singleLineTruncated = false;

  for (let i = 0; i < lineCap; i++) {
    const line = headLines[i];
    const added = kept.length === 0 ? line.length : line.length + 1;
    if (maxChars > 0 && usedChars + added > maxChars) {
      if (kept.length === 0) {
        const cutLen = Math.max(200, maxChars);
        kept.push(`${line.slice(0, cutLen)} ...[line truncated]`);
        singleLineTruncated = true;
      }
      hitCharBudget = true;
      break;
    }
    kept.push(line);
    usedChars += added;
  }

  const shownStart = firstLine;
  const shownEnd = shownStart + kept.length - 1;
  const totalLines = Math.max(lastLineNum, shownEnd);
  const remaining = Math.max(0, totalLines - shownEnd);
  const reachedEof = remaining === 0 && !singleLineTruncated;
  const budgetNote = hitCharBudget ? ' (char budget reached)' : '';
  let footer;
  if (remaining === 0) {
    footer = singleLineTruncated
      ? `[agy-idea] Lines ${shownStart}-${shownEnd} of ${totalLines} (EOF; line truncated at char budget).`
      : `[agy-idea] Lines ${shownStart}-${shownEnd} of ${totalLines} (EOF).`;
  } else {
    footer = `[agy-idea] Lines ${shownStart}-${shownEnd} of ${totalLines}${budgetNote}; ${remaining} more lines, pass offset=${shownEnd + 1} to continue.`;
  }

  return {
    text: `${kept.join('\n')}\n${footer}`,
    isNumbered: true,
    shownStart,
    shownEnd,
    totalLines,
    reachedEof,
    hitCharBudget,
    sawUpstreamTruncation,
  };
}

function computeWaterFillingCap(sizes, totalBudget) {
  const sum = sizes.reduce((acc, s) => acc + s, 0);
  if (sum <= totalBudget) return Infinity;
  const sorted = [...sizes].sort((a, b) => a - b);
  let remainingBudget = totalBudget;
  let remainingCount = sorted.length;
  for (const s of sorted) {
    const fair = Math.floor(remainingBudget / remainingCount);
    if (s <= fair) {
      remainingBudget -= s;
      remainingCount--;
    } else {
      return Math.max(1_500, fair);
    }
  }
  return Infinity;
}

function computeUpstreamReadLimit(requestedLimit) {
  // IDEA's upstream read_file applies head(limit/2) + tail(limit/2) truncation whenever remaining lines > limit.
  // Requesting >= 2*requestedLimit + 4 (capped at IDEA's 5000 max) guarantees the sequential head covers requestedLimit.
  return Math.min(5_000, Math.max(requestedLimit * 2 + 4, 2_000));
}

function extractReadEntries(args) {
  const rawList = [];
  const topPath = String(args?.file_path ?? args?.filePath ?? '').trim();
  if (topPath) {
    rawList.push({
      rawPath: topPath,
      offset: args?.offset,
      limit: args?.limit,
    });
  }
  let validFilesCount = 0;
  if (Array.isArray(args?.files)) {
    for (const item of args.files) {
      if (!item || typeof item !== 'object') continue;
      const rawPath = String(item.file_path ?? item.filePath ?? '').trim();
      if (!rawPath) continue;
      validFilesCount++;
      rawList.push({
        rawPath,
        offset: item.offset,
        limit: item.limit,
      });
    }
  }
  const isBatch = validFilesCount > 0 || rawList.length > 1;
  const defaultLimit = isBatch ? DEFAULT_BATCH_READ_LIMIT : DEFAULT_SINGLE_READ_LIMIT;
  const entries = rawList.slice(0, MAX_BATCH_READ_FILES).map((item) => ({
    rawPath: item.rawPath,
    offset: Number.isInteger(item.offset) ? Math.max(1, item.offset) : 1,
    limit: Number.isInteger(item.limit) && item.limit > 0
      ? Math.min(item.limit, MAX_SEQUENTIAL_READ_LIMIT)
      : defaultLimit,
  }));
  return {
    isBatch,
    entries,
    droppedCount: Math.max(0, rawList.length - entries.length),
  };
}

function extractSearchQueries(args) {
  const rawList = [];
  if (typeof args?.q === 'string' && args.q.trim()) {
    rawList.push(args.q.trim());
  }
  let validQueriesCount = 0;
  if (Array.isArray(args?.queries)) {
    for (const q of args.queries) {
      if (typeof q === 'string' && q.trim()) {
        validQueriesCount++;
        rawList.push(q.trim());
      }
    }
  }
  const unique = [...new Set(rawList)];
  const capped = unique.slice(0, MAX_BATCH_SEARCH_QUERIES);
  return {
    isBatch: validQueriesCount > 0 || capped.length > 1,
    queries: capped,
    droppedCount: Math.max(0, unique.length - capped.length),
  };
}

function trimBatchSearchPayload(payload, maxChars) {
  let serialized = JSON.stringify(payload);
  if (serialized.length <= maxChars) return { payload, serialized };

  const cloned = {
    results: payload.results.map((r) => (Array.isArray(r.items) ? { ...r, items: [...r.items] } : { ...r })),
    truncated: true,
  };
  if (payload.droppedQueries) cloned.droppedQueries = payload.droppedQueries;

  // Phase 1: shrink largest items arrays quickly down to 1 item each
  while ((serialized = JSON.stringify(cloned)).length > maxChars) {
    let largestIdx = -1;
    let largestLen = 1;
    for (let i = 0; i < cloned.results.length; i++) {
      const len = Array.isArray(cloned.results[i].items) ? cloned.results[i].items.length : 0;
      if (len > largestLen) {
        largestLen = len;
        largestIdx = i;
      }
    }
    if (largestIdx === -1) break;
    const dropBatch = serialized.length > maxChars * 1.5
      ? Math.max(1, Math.ceil((largestLen - 1) / 3))
      : 1;
    cloned.results[largestIdx].items.length = Math.max(1, largestLen - dropBatch);
    cloned.results[largestIdx].more = true;
  }

  // Phase 2: cap oversized raw/error strings if still over budget
  if (serialized.length > maxChars && cloned.results.length > 0) {
    const fieldCap = Math.max(200, Math.floor((maxChars * 0.7) / cloned.results.length));
    for (const entry of cloned.results) {
      if (typeof entry.raw === 'string' && entry.raw.length > fieldCap) {
        entry.raw = `${entry.raw.slice(0, fieldCap)}...[truncated]`;
      }
      if (typeof entry.error === 'string' && entry.error.length > fieldCap) {
        entry.error = `${entry.error.slice(0, fieldCap)}...[truncated]`;
      }
    }
    serialized = JSON.stringify(cloned);
  }

  // Phase 3: drop remaining single items or trailing results as last resort to enforce hard char cap
  for (let i = cloned.results.length - 1; i >= 0 && serialized.length > maxChars; i--) {
    if (Array.isArray(cloned.results[i].items) && cloned.results[i].items.length > 0) {
      cloned.results[i].items = [];
      cloned.results[i].more = true;
      serialized = JSON.stringify(cloned);
    }
  }
  while (cloned.results.length > 1 && serialized.length > maxChars) {
    cloned.results.pop();
    cloned.droppedQueries = (cloned.droppedQueries || 0) + 1;
    serialized = JSON.stringify(cloned);
  }

  return { payload: cloned, serialized };
}

function cleanUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function normalizePathArray(projectRoot, arr, baseRoot = '') {
  if (!Array.isArray(arr)) return undefined;
  const normalized = arr
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => toProjectRelativePath(projectRoot, item, baseRoot));
  return normalized.length > 0 ? normalized : undefined;
}

export const CORE_TOOL_DEFINITIONS = [
  {
    name: 'idea_diagnostics',
    upstreamTool: 'lint_files',
    description:
      'Run fast in-memory IntelliJ PSI/compiler inspections on specific project files (milliseconds, no mvn/gradle spawn). Pass absolute or project-relative paths.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'File paths (absolute or project-relative) to inspect.',
        },
        min_severity: {
          type: 'string',
          enum: ['error', 'warning'],
          description: 'Minimum severity to return. Defaults to "error"; use "warning" to include inspections.',
        },
        timeout: {
          type: 'integer',
          description: 'Timeout in milliseconds (default: 10000).',
        },
        projectPath: PROJECT_PATH_PROP,
      },
      required: ['files'],
    },
    validateArgs(args) {
      const rawFiles = Array.isArray(args?.files)
        ? args.files
        : (typeof args?.filePath === 'string' ? [args.filePath] : []);
      const validFiles = rawFiles.filter((item) => typeof item === 'string' && item.trim());
      if (validFiles.length === 0) {
        return 'idea_diagnostics requires non-empty `files`.';
      }
      return '';
    },
    extractPathHints(args) {
      if (Array.isArray(args?.files)) return args.files;
      if (typeof args?.filePath === 'string') return [args.filePath];
      return [];
    },
    buildSteps(args, projectRoot, baseRoot = '') {
      const rawFiles = Array.isArray(args?.files)
        ? args.files
        : (typeof args?.filePath === 'string' ? [args.filePath] : []);
      const files = normalizePathArray(projectRoot, rawFiles, baseRoot) || [];
      const minSeverity = args?.min_severity === 'warning' ? 'warning' : 'error';
      return [
        {
          tool: 'lint_files',
          args: cleanUndefined({
            files,
            min_severity: minSeverity,
            timeout: Number.isInteger(args?.timeout) && args.timeout > 0 ? args.timeout : 10_000,
          }),
        },
      ];
    },
  },
  {
    name: 'idea_read_decompiled',
    upstreamTool: 'read_file',
    batchable: true,
    description:
      'Read external library sources (`*-sources.jar!/.../*.java|*.kt`) or Fernflower-decompiled bytecode (`.jar!/pkg/Foo.class`, `jar://`, `jrt://`) from open IDEA project dependencies and JDK. Supports batch `files` and exact sequential `offset`/`limit` slicing. Do NOT use for local workspace files (use native `read_file`) or JARs outside the open project dependencies (use `javap`/`jar`).',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description:
            'Single archive/JDK virtual path (`jar://...`, `jrt://...`, `...-sources.jar!/pkg/Foo.java`, or `/path/lib.jar!/pkg/Bar.class`). Use `files` to read multiple entries in one call.',
        },
        offset: {
          type: 'integer',
          description: '1-based starting line number (default: 1).',
        },
        limit: {
          type: 'integer',
          description: 'Exact max sequential lines to return (default: 800 single / 250 per batch entry; max: 2500).',
        },
        files: {
          type: 'array',
          description: 'Batch read list (up to 10 entries) executed concurrently in one call.',
          items: {
            type: 'object',
            properties: {
              file_path: { type: 'string' },
              offset: { type: 'integer' },
              limit: { type: 'integer' },
            },
            required: ['file_path'],
          },
        },
        projectPath: PROJECT_PATH_PROP,
      },
    },
    validateArgs(args) {
      const { entries } = extractReadEntries(args);
      if (entries.length === 0) {
        return 'idea_read_decompiled requires non-empty `file_path` or `files`.';
      }
      return '';
    },
    extractPathHints(args) {
      const { entries } = extractReadEntries(args);
      return entries.map((e) => e.rawPath).filter((p) => !isVirtualIdePath(p));
    },
    buildSteps(args, projectRoot, baseRoot = '') {
      const { isBatch, entries } = extractReadEntries(args);
      return entries.map((entry) => {
        const normalizedPath = isVirtualIdePath(entry.rawPath)
          ? entry.rawPath
          : toProjectRelativePath(projectRoot, entry.rawPath, baseRoot);
        return {
          tool: 'read_file',
          meta: {
            filePath: entry.rawPath,
            requestedOffset: entry.offset,
            requestedLimit: entry.limit,
            isBatch,
          },
          args: cleanUndefined({
            file_path: normalizedPath,
            offset: entry.offset,
            limit: computeUpstreamReadLimit(entry.limit),
          }),
        };
      });
    },
    formatResult(stepResults, rawArgs) {
      const parsedArgs = extractReadEntries(rawArgs);
      const isBatch = parsedArgs.isBatch || stepResults.length > 1 || stepResults[0]?.step?.meta?.isBatch === true;
      if (!isBatch && stepResults.length === 1) {
        const { step, res } = stepResults[0];
        if (res?.isError) return res;
        const rawText = extractToolText(res);
        const sliced = sliceIdeaNumberedReadResult(rawText, {
          requestedLimit: step?.meta?.requestedLimit ?? DEFAULT_SINGLE_READ_LIMIT,
          maxChars: SINGLE_READ_MAX_CHARS,
        });
        if (!sliced.isNumbered && !sliced.hitCharBudget) {
          return res;
        }
        return {
          content: [{ type: 'text', text: sliced.text }],
        };
      }

      const preSliced = stepResults.map(({ step, res }) => {
        const rawText = extractToolText(res);
        if (res?.isError) {
          return {
            filePath: step?.meta?.filePath || step?.args?.file_path || '',
            isError: true,
            text: rawText || 'read_file failed',
            rawText,
            requestedLimit: step?.meta?.requestedLimit ?? DEFAULT_BATCH_READ_LIMIT,
          };
        }
        const initial = sliceIdeaNumberedReadResult(rawText, {
          requestedLimit: step?.meta?.requestedLimit ?? DEFAULT_BATCH_READ_LIMIT,
          maxChars: SINGLE_READ_MAX_CHARS,
        });
        return {
          filePath: step?.meta?.filePath || step?.args?.file_path || '',
          isError: false,
          text: initial.text,
          rawText,
          requestedLimit: step?.meta?.requestedLimit ?? DEFAULT_BATCH_READ_LIMIT,
        };
      });

      const okItems = preSliced.filter((item) => !item.isError);
      const perItemCap = okItems.length > 0
        ? computeWaterFillingCap(okItems.map((i) => i.text.length), BATCH_READ_MAX_CHARS)
        : Infinity;

      const total = preSliced.length;
      const sections = preSliced.map((item, idx) => {
        if (item.isError) {
          return `=== [${idx + 1}/${total}] ${item.filePath} (ERROR) ===\n${item.text}`;
        }
        let body = item.text;
        if (Number.isFinite(perItemCap) && body.length > perItemCap) {
          body = sliceIdeaNumberedReadResult(item.rawText, {
            requestedLimit: item.requestedLimit,
            maxChars: perItemCap,
          }).text;
        }
        return `=== [${idx + 1}/${total}] ${item.filePath} ===\n${body}`;
      });

      if (parsedArgs.droppedCount > 0) {
        sections.push(`[agy-idea] ${parsedArgs.droppedCount} additional file(s) omitted (max ${MAX_BATCH_READ_FILES} per batch call).`);
      }

      const allFailed = preSliced.every((item) => item.isError);
      return {
        ...(allFailed ? { isError: true } : {}),
        content: [{ type: 'text', text: sections.join('\n\n') }],
      };
    },
  },
  {
    name: 'idea_symbol_info',
    upstreamTool: 'get_symbol_info',
    description:
      'Get resolved PSI type, generic signature, declaration, and Javadoc/KDoc for the symbol at a 1-based line and column.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'File path (absolute or project-relative).',
        },
        line: {
          type: 'integer',
          description: '1-based line number.',
        },
        column: {
          type: 'integer',
          description: '1-based column number.',
        },
        projectPath: PROJECT_PATH_PROP,
      },
      required: ['filePath', 'line', 'column'],
    },
    extractPathHints(args) {
      return typeof args?.filePath === 'string' ? [args.filePath] : [];
    },
    buildSteps(args, projectRoot, baseRoot = '') {
      return [
        {
          tool: 'get_symbol_info',
          args: {
            filePath: toProjectRelativePath(projectRoot, args?.filePath, baseRoot),
            line: Number(args?.line),
            column: Number(args?.column),
          },
        },
      ];
    },
  },
  {
    name: 'idea_search_symbol',
    upstreamTool: 'search_symbol',
    batchable: true,
    description:
      'Search classes, interfaces, methods, or fields via IntelliJ symbol index. Pass `queries` to search multiple symbols in one call. Set `include_external: true` to locate dependency/JDK paths for `idea_read_decompiled`. For call chains, pass the FQN to `idea_call_hierarchy`.',
    inputSchema: {
      type: 'object',
      properties: {
        q: {
          type: 'string',
          description: 'Single symbol query or CamelHump fragment (e.g. "OrderService"). Use `queries` for batch lookups.',
        },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: 'Batch symbol queries (up to 15) executed concurrently in one call.',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional directory/file scope filter.',
        },
        include_external: {
          type: 'boolean',
          description: 'Include external JAR dependencies and JDK classes (default: false).',
        },
        limit: {
          type: 'integer',
          description: 'Max results per query (default: 20).',
        },
        projectPath: PROJECT_PATH_PROP,
      },
    },
    validateArgs(args) {
      const { queries } = extractSearchQueries(args);
      if (queries.length === 0) {
        return 'idea_search_symbol requires non-empty `q` or `queries`.';
      }
      return '';
    },
    extractPathHints(args) {
      return Array.isArray(args?.paths) ? args.paths : [];
    },
    buildSteps(args, projectRoot, baseRoot = '') {
      const { isBatch, queries } = extractSearchQueries(args);
      const normalizedPaths = normalizePathArray(projectRoot, args?.paths, baseRoot);
      const includeExternal = typeof args?.include_external === 'boolean' ? args.include_external : undefined;
      const limit = Number.isInteger(args?.limit) ? args.limit : undefined;
      return queries.map((qStr) => ({
        tool: 'search_symbol',
        meta: { query: qStr, isBatch },
        args: cleanUndefined({
          q: qStr,
          paths: normalizedPaths,
          include_external: includeExternal,
          limit,
        }),
      }));
    },
    formatResult(stepResults, rawArgs) {
      const { isBatch, droppedCount } = extractSearchQueries(rawArgs);
      if (!isBatch && stepResults.length === 1) {
        return stepResults[0].res;
      }

      const results = stepResults.map(({ step, res }) => {
        const q = step?.meta?.query || step?.args?.q || '';
        const text = extractToolText(res);
        if (res?.isError) {
          return { q, error: text || 'search_symbol failed' };
        }
        if (res?.structuredContent && typeof res.structuredContent === 'object' && !Array.isArray(res.structuredContent)) {
          return { ...res.structuredContent, q };
        }
        const trimmed = text.trim();
        if (trimmed.startsWith('{')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              return { ...parsed, q };
            }
          } catch {
            // fall through to raw text
          }
        }
        return { q, raw: text };
      });

      const basePayload = {
        results,
        ...(droppedCount > 0 ? { droppedQueries: droppedCount } : {}),
      };
      const { payload, serialized } = trimBatchSearchPayload(basePayload, BATCH_SEARCH_MAX_CHARS);
      const allFailed = results.every((r) => Boolean(r.error));
      return {
        ...(allFailed ? { isError: true } : {}),
        structuredContent: payload,
        content: [{ type: 'text', text: serialized }],
      };
    },
  },
  {
    name: 'idea_call_hierarchy',
    upstreamTool: 'analyze_calls',
    description:
      'Analyze incoming callers or outgoing callees of a JVM symbol via IntelliJ PSI hierarchy (resolves interface implementations, overrides, constructors, and external JAR dependencies).',
    inputSchema: {
      type: 'object',
      properties: {
        symbolFqn: {
          type: 'string',
          description: 'Fully qualified symbol name (e.g. "com.example.OrderService.createOrder" or class FQN).',
        },
        analysisKind: {
          type: 'string',
          enum: ['INCOMING_CALLS', 'OUTGOING_CALLS'],
          description: '"INCOMING_CALLS" (callers) or "OUTGOING_CALLS" (callees).',
        },
        depth: {
          type: 'integer',
          description: 'Traversal depth (default: 2).',
        },
        maxChildren: {
          type: 'integer',
          description: 'Max children per node.',
        },
        maxNodes: {
          type: 'integer',
          description: 'Max total nodes returned.',
        },
        treePath: {
          type: 'array',
          items: { type: 'string' },
          description: 'Subtree path for pagination.',
        },
        childOffset: {
          type: 'integer',
          description: 'Child offset for pagination.',
        },
        timeout: {
          type: 'integer',
          description: 'Timeout in milliseconds.',
        },
        projectPath: PROJECT_PATH_PROP,
      },
      required: ['symbolFqn', 'analysisKind'],
    },
    extractPathHints() {
      return [];
    },
    buildSteps(args) {
      return [
        {
          tool: 'analyze_calls',
          args: cleanUndefined({
            symbolFqn: String(args?.symbolFqn || ''),
            analysisKind: args?.analysisKind,
            depth: Number.isInteger(args?.depth) ? args.depth : undefined,
            maxChildren: Number.isInteger(args?.maxChildren) ? args.maxChildren : undefined,
            maxNodes: Number.isInteger(args?.maxNodes) ? args.maxNodes : undefined,
            treePath: Array.isArray(args?.treePath) ? args.treePath : undefined,
            childOffset: Number.isInteger(args?.childOffset) ? args.childOffset : undefined,
            timeout: Number.isInteger(args?.timeout) ? args.timeout : undefined,
          }),
        },
      ];
    },
  },
  {
    name: 'idea_rename_symbol',
    upstreamTool: 'rename_refactoring',
    description:
      'Perform safe cross-module PSI Rename Refactoring in IntelliJ (updates declaration, all call sites, overrides, and imports).',
    inputSchema: {
      type: 'object',
      properties: {
        pathInProject: {
          type: 'string',
          description: 'File path containing the symbol (absolute or project-relative).',
        },
        symbolName: {
          type: 'string',
          description: 'Current exact name of the symbol.',
        },
        newName: {
          type: 'string',
          description: 'New valid identifier name.',
        },
        projectPath: PROJECT_PATH_PROP,
      },
      required: ['pathInProject', 'symbolName', 'newName'],
    },
    extractPathHints(args) {
      const p = args?.pathInProject || args?.filePath;
      return typeof p === 'string' ? [p] : [];
    },
    buildSteps(args, projectRoot, baseRoot = '') {
      const rawPath = args?.pathInProject || args?.filePath || '';
      return [
        {
          tool: 'rename_refactoring',
          args: {
            pathInProject: toProjectRelativePath(projectRoot, rawPath, baseRoot),
            symbolName: String(args?.symbolName || ''),
            newName: String(args?.newName || ''),
          },
        },
      ];
    },
  },
  {
    name: 'idea_execute_run',
    upstreamTool: 'execute_run_configuration',
    description:
      'Execute an IntelliJ Run Configuration by `configurationName`, or run a single JUnit `@Test` / `main` entry directly via `filePath` + 1-based `line` and capture console output.',
    inputSchema: {
      type: 'object',
      properties: {
        configurationName: {
          type: 'string',
          description: 'Saved Run Configuration name (optional when using `filePath` + `line`).',
        },
        filePath: {
          type: 'string',
          description: 'Source file path containing a runnable test or main entry.',
        },
        line: {
          type: 'integer',
          description: '1-based gutter line number of the `@Test` or `main` method.',
        },
        timeout: {
          type: 'integer',
          description: 'Execution timeout in milliseconds (default: 60000).',
        },
        waitForExit: {
          type: 'boolean',
          description: 'Wait for process completion and return output (default: true). Set false for long-lived servers.',
        },
        programArguments: {
          type: 'string',
          description: 'Optional CLI arguments override.',
        },
        workingDirectory: {
          type: 'string',
          description: 'Optional working directory override.',
        },
        envs: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional environment variables map.',
        },
        projectPath: PROJECT_PATH_PROP,
      },
    },
    extractPathHints(args) {
      const hints = [];
      if (typeof args?.filePath === 'string' && args.filePath.trim()) {
        hints.push(args.filePath);
      } else if (
        typeof args?.workingDirectory === 'string'
        && isAbsolute(args.workingDirectory)
        && inferProjectRootFromPath(args.workingDirectory)
      ) {
        hints.push(args.workingDirectory);
      }
      return hints;
    },
    buildSteps(args, projectRoot, baseRoot = '') {
      return [
        {
          tool: 'execute_run_configuration',
          args: cleanUndefined({
            configurationName: typeof args?.configurationName === 'string' ? args.configurationName : undefined,
            filePath: typeof args?.filePath === 'string' && args.filePath.trim()
              ? toProjectRelativePath(projectRoot, args.filePath, baseRoot)
              : undefined,
            line: Number.isInteger(args?.line) ? args.line : undefined,
            timeout: Number.isInteger(args?.timeout) ? args.timeout : undefined,
            waitForExit: typeof args?.waitForExit === 'boolean' ? args.waitForExit : undefined,
            programArguments: typeof args?.programArguments === 'string' ? args.programArguments : undefined,
            workingDirectory: typeof args?.workingDirectory === 'string' ? args.workingDirectory : undefined,
            envs: args?.envs && typeof args.envs === 'object' ? args.envs : undefined,
          }),
        },
      ];
    },
  },
  {
    name: 'idea_build_project',
    upstreamTool: 'build_project',
    description:
      'Trigger IntelliJ incremental JPS/Gradle compilation ONLY when needed for annotation processors / generated sources (MapStruct, Lombok, QueryDSL, Protobuf) or full cross-module build verification. For routine error checks on edited files, use `idea_diagnostics` instead.',
    inputSchema: {
      type: 'object',
      properties: {
        rebuild: {
          type: 'boolean',
          description: 'Full rebuild instead of incremental build (default: false).',
        },
        filesToRebuild: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional specific files to compile/rebuild.',
        },
        timeout: {
          type: 'integer',
          description: 'Timeout in milliseconds (default: 60000).',
        },
        projectPath: PROJECT_PATH_PROP,
      },
    },
    extractPathHints(args) {
      return Array.isArray(args?.filesToRebuild) ? args.filesToRebuild : [];
    },
    buildSteps(args, projectRoot, baseRoot = '') {
      return [
        {
          tool: 'build_project',
          args: cleanUndefined({
            rebuild: typeof args?.rebuild === 'boolean' ? args.rebuild : undefined,
            filesToRebuild: normalizePathArray(projectRoot, args?.filesToRebuild, baseRoot),
            timeout: Number.isInteger(args?.timeout) ? args.timeout : undefined,
          }),
        },
      ];
    },
  },
];

export const DEBUGGER_CORE_TOOL_DEFINITIONS = [
  {
    name: 'idea_debug_start',
    upstreamTool: 'xdebug_start_debugger_session',
    description:
      'Start an IntelliJ JVM debugger session by `configurationName` or `filePath` + `line` (e.g. a JUnit `@Test` method).',
    inputSchema: {
      type: 'object',
      properties: {
        configurationName: { type: 'string', description: 'Saved Run Configuration name.' },
        filePath: { type: 'string', description: 'Source file path for gutter test/main launch.' },
        line: { type: 'integer', description: '1-based line number.' },
        timeout: { type: 'integer', description: 'Timeout waiting for first pause in ms.' },
        programArguments: { type: 'string' },
        workingDirectory: { type: 'string' },
        envs: { type: 'object', additionalProperties: { type: 'string' } },
        projectPath: PROJECT_PATH_PROP,
      },
    },
    extractPathHints(args) {
      const hints = [];
      if (typeof args?.filePath === 'string' && args.filePath.trim()) {
        hints.push(args.filePath);
      } else if (
        typeof args?.workingDirectory === 'string'
        && isAbsolute(args.workingDirectory)
        && inferProjectRootFromPath(args.workingDirectory)
      ) {
        hints.push(args.workingDirectory);
      }
      return hints;
    },
    buildSteps(args, projectRoot, baseRoot = '') {
      return [
        {
          tool: 'xdebug_start_debugger_session',
          args: cleanUndefined({
            configurationName: args?.configurationName,
            filePath: typeof args?.filePath === 'string' && args.filePath.trim()
              ? toProjectRelativePath(projectRoot, args.filePath, baseRoot)
              : undefined,
            line: Number.isInteger(args?.line) ? args.line : undefined,
            timeout: Number.isInteger(args?.timeout) && args.timeout > 0 ? args.timeout : undefined,
            programArguments: args?.programArguments,
            workingDirectory: args?.workingDirectory,
            envs: args?.envs,
          }),
        },
      ];
    },
  },
  {
    name: 'idea_debug_breakpoint',
    upstreamTool: 'xdebug_set_breakpoint',
    description:
      'Manage IntelliJ line/conditional/trace breakpoints (`op`: "set", "remove", or "list").',
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['set', 'remove', 'list'],
          description: 'Operation: "set" (create/update), "remove", or "list".',
        },
        filePath: { type: 'string', description: 'Source file path (for set/remove/list filter).' },
        line: { type: 'integer', description: '1-based line number (for set/remove).' },
        breakpointId: { type: 'string', description: 'Breakpoint ID (optional for update/remove).' },
        condition: { type: 'string', description: 'Optional Java/Kotlin boolean condition expression.' },
        logExpression: { type: 'string', description: 'Optional non-suspending tracepoint expression (use with suspendPolicy: "NONE").' },
        suspendPolicy: { type: 'string', enum: ['ALL', 'THREAD', 'NONE'] },
        temporary: { type: 'boolean' },
        sessionId: { type: 'string' },
        projectPath: PROJECT_PATH_PROP,
      },
      required: ['op'],
    },
    extractPathHints(args) {
      return typeof args?.filePath === 'string' ? [args.filePath] : [];
    },
    buildSteps(args, projectRoot, baseRoot = '') {
      const relFile = typeof args?.filePath === 'string' && args.filePath.trim()
        ? toProjectRelativePath(projectRoot, args.filePath, baseRoot)
        : undefined;
      if (args?.op === 'remove') {
        return [
          {
            tool: 'xdebug_remove_breakpoint',
            args: cleanUndefined({
              breakpointId: args?.breakpointId,
              filePath: relFile,
              line: Number.isInteger(args?.line) ? args.line : undefined,
            }),
          },
        ];
      }
      if (args?.op === 'list') {
        return [
          {
            tool: 'xdebug_list_breakpoints',
            args: cleanUndefined({
              filePath: relFile,
              sessionId: args?.sessionId,
            }),
          },
        ];
      }
      return [
        {
          tool: 'xdebug_set_breakpoint',
          args: cleanUndefined({
            breakpointId: args?.breakpointId,
            sessionId: args?.sessionId,
            filePath: relFile,
            line: Number.isInteger(args?.line) ? args.line : undefined,
            condition: args?.condition,
            logExpression: args?.logExpression,
            suspendPolicy: args?.suspendPolicy,
            temporary: typeof args?.temporary === 'boolean' ? args.temporary : undefined,
          }),
        },
      ];
    },
  },
  {
    name: 'idea_debug_control',
    upstreamTool: 'xdebug_control_session',
    description:
      'Control a debug session: STEP_OVER, STEP_INTO, STEP_OUT, RESUME, PAUSE, STOP, WAIT_FOR_PAUSE, or DRAIN_EVENTS.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Debug session ID.' },
        action: {
          type: 'string',
          enum: ['STEP_OVER', 'STEP_INTO', 'STEP_OUT', 'RESUME', 'PAUSE', 'STOP', 'WAIT_FOR_PAUSE', 'DRAIN_EVENTS'],
        },
        timeout: { type: 'integer' },
        projectPath: PROJECT_PATH_PROP,
      },
      required: ['action'],
    },
    extractPathHints() {
      return [];
    },
    buildSteps(args) {
      return [
        {
          tool: 'xdebug_control_session',
          args: cleanUndefined({
            sessionId: args?.sessionId,
            action: args?.action,
            timeout: Number.isInteger(args?.timeout) ? args.timeout : undefined,
          }),
        },
      ];
    },
  },
  {
    name: 'idea_debug_stack',
    upstreamTool: 'xdebug_get_stack',
    description:
      'Inspect paused stack frames and local variables (`includeValues: true` also fetches current frame variables).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        threadId: { type: 'string' },
        frameIndex: { type: 'integer', description: '0-based frame index when fetching frame values (default: 0).' },
        includeValues: { type: 'boolean', description: 'Also inspect local variables of `frameIndex` (default: true).' },
        limit: { type: 'integer' },
        depth: { type: 'integer' },
        projectPath: PROJECT_PATH_PROP,
      },
    },
    extractPathHints() {
      return [];
    },
    buildSteps(args) {
      const steps = [
        {
          tool: 'xdebug_get_stack',
          args: cleanUndefined({
            sessionId: args?.sessionId,
            threadId: args?.threadId,
            limit: Number.isInteger(args?.limit) ? args.limit : undefined,
          }),
        },
      ];
      if (args?.includeValues !== false) {
        steps.push({
          tool: 'xdebug_get_frame_values',
          args: cleanUndefined({
            sessionId: args?.sessionId,
            frameIndex: Number.isInteger(args?.frameIndex) ? args.frameIndex : 0,
            depth: Number.isInteger(args?.depth) ? args.depth : undefined,
          }),
        });
      }
      return steps;
    },
  },
  {
    name: 'idea_debug_eval',
    upstreamTool: 'xdebug_evaluate_expression',
    description:
      'Evaluate an arbitrary Java/Kotlin expression in the context of a paused debugger stack frame.',
    inputSchema: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'Java/Kotlin expression to evaluate.' },
        sessionId: { type: 'string' },
        frameIndex: { type: 'integer', description: '0-based stack frame index (default: 0).' },
        depth: { type: 'integer' },
        projectPath: PROJECT_PATH_PROP,
      },
      required: ['expression'],
    },
    extractPathHints() {
      return [];
    },
    buildSteps(args) {
      return [
        {
          tool: 'xdebug_evaluate_expression',
          args: cleanUndefined({
            sessionId: args?.sessionId,
            frameIndex: Number.isInteger(args?.frameIndex) ? args.frameIndex : undefined,
            expression: String(args?.expression || ''),
            depth: Number.isInteger(args?.depth) ? args.depth : undefined,
          }),
        },
      ];
    },
  },
  {
    name: 'idea_debug_status',
    upstreamTool: 'xdebug_get_debugger_status',
    description: 'Get active IntelliJ debugger sessions and their pause/running state.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: PROJECT_PATH_PROP,
      },
    },
    extractPathHints() {
      return [];
    },
    buildSteps() {
      return [{ tool: 'xdebug_get_debugger_status', args: {} }];
    },
  },
];

export function resolveDebuggerMode(env = process.env, dataDir = resolveDataDir(env)) {
  const rawEnv = String(env.AGY_IDEA_DEBUGGER || '').trim().toLowerCase();
  if (rawEnv === '1' || rawEnv === 'true' || rawEnv === 'core' || rawEnv === 'on') {
    return 'core';
  }
  if (rawEnv === '0' || rawEnv === 'false' || rawEnv === 'off') {
    return 'off';
  }
  const cfg = readPluginConfig(dataDir);
  if (cfg?.debugger === true || cfg?.debugger === 'core') return 'core';
  return 'off';
}

export function getActiveToolDefinitions(env = process.env, dataDir = resolveDataDir(env)) {
  const mode = resolveDebuggerMode(env, dataDir);
  const defs = mode === 'core'
    ? [...CORE_TOOL_DEFINITIONS, ...DEBUGGER_CORE_TOOL_DEFINITIONS]
    : [...CORE_TOOL_DEFINITIONS];

  for (const def of defs) {
    if (BLOCKED_UPSTREAM_TOOLS.has(def.upstreamTool)) {
      throw new Error(`Security invariant violation: blocked upstream tool "${def.upstreamTool}" cannot be registered`);
    }
  }
  return defs;
}

export function getExposedMcpTools(env = process.env, dataDir = resolveDataDir(env)) {
  return getActiveToolDefinitions(env, dataDir).map((def) => ({
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
  }));
}

export function findToolDefinition(toolName, env = process.env, dataDir = resolveDataDir(env)) {
  if (BLOCKED_UPSTREAM_TOOLS.has(toolName)) {
    return null;
  }
  // Allow calling debugger tools explicitly even if hidden from default list? No — keep list & call consistent,
  // unless env turns debugger on.
  return getActiveToolDefinitions(env, dataDir).find((d) => d.name === toolName) || null;
}

export function assertUpstreamToolAllowed(upstreamToolName) {
  if (BLOCKED_UPSTREAM_TOOLS.has(upstreamToolName)) {
    throw new Error(`Upstream tool "${upstreamToolName}" is blocked by agy-idea security policy`);
  }
}
