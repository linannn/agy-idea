#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalizePath,
  extractOpenProjectsFromError,
  findDisabledMcpPlugins,
  inferProjectRootFromPath,
  isNoSuitableProjectError,
  isSubpathOrEqual,
  isVirtualIdePath,
  loadActiveWorkspaceHints,
  matchOpenProjectRoots,
  pathsEqual,
  resolveDataDir,
  toPosixPath,
  validateStreamUrl,
} from './discovery.mjs';
import { discoverAndConnectIdeaClient } from './stream-client.mjs';
import {
  assertUpstreamToolAllowed,
  BLOCKED_UPSTREAM_TOOLS,
  findToolDefinition,
  getExposedMcpTools,
} from './tool-catalog.mjs';

const BRIDGE_NAME = 'agy-idea';
const BRIDGE_VERSION = '1.1.1';
const DEFAULT_INTERACTIVE_PROBE_TIMEOUT_MS = 1_000;
const BATCH_CONCURRENCY = 4;
const OPEN_PROJECTS_CACHE_TTL_MS = 30_000;
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const LONG_RUNNING_UPSTREAM_TOOLS = new Set([
  'execute_run_configuration',
  'build_project',
  'xdebug_start_debugger_session',
  'xdebug_control_session',
]);
const NON_IDEMPOTENT_UPSTREAM_TOOLS = new Set([
  'execute_run_configuration',
  'build_project',
  'rename_refactoring',
  'xdebug_start_debugger_session',
  'xdebug_set_breakpoint',
  'xdebug_remove_breakpoint',
  'xdebug_control_session',
  'xdebug_evaluate_expression',
]);

function isRecoverableConnectionError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  if (
    code === 'ECONNREFUSED'
    || code === 'ECONNRESET'
    || code === 'EPIPE'
    || code === 'EHOSTUNREACH'
    || code === 'ERR_SSE_PREMATURE_CLOSE'
  ) {
    return true;
  }
  const msg = String(err.message || '');
  if (/timed out/i.test(msg)) {
    return false;
  }
  return /ECONNREFUSED|ECONNRESET|socket hang up|HTTP 404/i.test(msg);
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  let aborted = false;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!aborted && nextIdx < items.length) {
        const idx = nextIdx++;
        try {
          results[idx] = await worker(items[idx], idx);
        } catch (err) {
          aborted = true;
          throw err;
        }
      }
    }),
  );
  return results;
}

function findOutOfProjectRelativeTargets(baseRoot, targetProjectPath, relativePaths) {
  const root = typeof baseRoot === 'string' ? baseRoot : (baseRoot?.root || '');
  if (!root || !targetProjectPath || pathsEqual(root, targetProjectPath)) {
    return [];
  }
  if (!Array.isArray(relativePaths) || relativePaths.length === 0) {
    return [];
  }
  const outside = [];
  for (const relPath of relativePaths) {
    const relPosix = toPosixPath(relPath).replace(/^\.\//, '');
    if (!relPosix) continue;
    const anchored = canonicalizePath(resolve(root, relPosix));
    if (
      anchored
      && isSubpathOrEqual(root, anchored)
      && existsSync(anchored)
      && !isSubpathOrEqual(targetProjectPath, anchored)
    ) {
      outside.push({ raw: relPath, anchored });
    }
  }
  return outside;
}

function resolveRawOpenProjectPath(openProjects, matchedCanon) {
  if (!matchedCanon) return '';
  const exact = openProjects.find((p) => pathsEqual(p, matchedCanon));
  return exact || matchedCanon;
}

export class IdeaBridgeRouter {
  constructor(options = {}) {
    this.env = options.env || process.env;
    this.dataDir = options.dataDir || resolveDataDir(this.env);
    const envProbe = Number.parseInt(String(this.env.AGY_IDEA_PROBE_TIMEOUT_MS || ''), 10);
    this.probeTimeoutMs = Number.isInteger(options.probeTimeoutMs) && options.probeTimeoutMs > 0
      ? options.probeTimeoutMs
      : (Number.isInteger(envProbe) && envProbe > 0 ? envProbe : DEFAULT_INTERACTIVE_PROBE_TIMEOUT_MS);
    this.openProjectsCacheTtlMs = Number.isInteger(options.openProjectsCacheTtlMs)
      ? options.openProjectsCacheTtlMs
      : OPEN_PROJECTS_CACHE_TTL_MS;
    this.client = null;
    this._connectingClientPromise = null;
    this._retiredClients = new Set();
    this._closeEpoch = 0;
    this.knownOpenProjects = [];
    this.knownOpenProjectsUpdatedAt = 0;
    this.upstreamRoots = [];
    this.upstreamRootsStale = false;
  }

  _getFreshOpenProjects() {
    if (this.knownOpenProjects.length === 0) return [];
    if (this.openProjectsCacheTtlMs > 0 && Date.now() - this.knownOpenProjectsUpdatedAt > this.openProjectsCacheTtlMs) {
      return [];
    }
    return this.knownOpenProjects;
  }

  _setKnownOpenProjects(openProjects = []) {
    this.knownOpenProjects = Array.isArray(openProjects) ? [...openProjects] : [];
    this.knownOpenProjectsUpdatedAt = this.knownOpenProjects.length > 0 ? Date.now() : 0;
  }

  _getProbeSentinelPath() {
    return join(this.dataDir, '__agy_idea_probe__');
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
    this.upstreamRootsStale = false;
  }

  markUpstreamRootsStale() {
    this.upstreamRootsStale = true;
  }

  _retireClient(client) {
    if (!client) return;
    if (this.client === client) {
      this.client = null;
      this._setKnownOpenProjects([]);
    }
    for (const c of this._retiredClients) {
      if (c._closed) this._retiredClients.delete(c);
    }
    if (!client._closed) {
      this._retiredClients.add(client);
      client.retire();
    }
  }

  async ensureIdeaClient() {
    const epoch = this._closeEpoch;
    while (this.client && !this.client._closed && !this.client._retired) {
      if (this.client.initialized) {
        return this.client;
      }
      const pendingReconnect = this.client._connectingPromise;
      if (!pendingReconnect) {
        this._retireClient(this.client);
        break;
      }
      const candidate = this.client;
      try {
        await pendingReconnect;
      } catch {
        if (this._closeEpoch !== epoch) {
          return null;
        }
        if (this.client === candidate) {
          this._retireClient(candidate);
        }
        continue;
      }
      if (this._closeEpoch !== epoch) {
        return null;
      }
      if (this.client === candidate && candidate.initialized && !candidate._closed && !candidate._retired) {
        return candidate;
      }
    }
    if (this._closeEpoch !== epoch) {
      return null;
    }
    if (this._connectingClientPromise) {
      return this._connectingClientPromise;
    }
    this._connectingClientPromise = discoverAndConnectIdeaClient({
      env: this.env,
      probeTimeoutMs: this.probeTimeoutMs,
      clientName: BRIDGE_NAME,
    })
      .then((connected) => {
        if (this._closeEpoch !== epoch) {
          connected?.close().catch(() => {});
          return null;
        }
        if (!connected) {
          return null;
        }
        if (this.client && this.client !== connected) {
          this._retireClient(this.client);
        }
        this.client = connected;
        return connected;
      })
      .finally(() => {
        this._connectingClientPromise = null;
      });
    return this._connectingClientPromise;
  }

  _resolveProjectCandidates(toolDef, rawArgs) {
    const explicitProjectPath = typeof rawArgs?.projectPath === 'string' && rawArgs.projectPath.trim()
      ? canonicalizePath(rawArgs.projectPath.trim())
      : '';

    const argFilePaths = [];
    const argInferredRoots = [];
    const argRelativePaths = [];
    const rawHints = toolDef.extractPathHints ? toolDef.extractPathHints(rawArgs) : [];
    for (const h of rawHints) {
      const trimmed = typeof h === 'string' ? h.trim() : '';
      if (!trimmed || isVirtualIdePath(trimmed)) {
        continue;
      }
      // Only absolute paths / file:// URIs carry workspace root information; relative paths must not pollute authoritative hints
      if (!isAbsolute(trimmed) && !trimmed.startsWith('file://')) {
        argRelativePaths.push(trimmed);
        continue;
      }
      const canonH = canonicalizePath(trimmed);
      if (canonH) argFilePaths.push(canonH);
      const inferred = inferProjectRootFromPath(trimmed);
      if (inferred) {
        const canonInferred = canonicalizePath(inferred);
        if (canonInferred) argInferredRoots.push(canonInferred);
      }
    }
    const uniqueArgFiles = [...new Set(argFilePaths)];
    const uniqueArgRoots = [...new Set(argInferredRoots)];
    const uniqueArgRelativePaths = [...new Set(argRelativePaths)];
    const upstreamRoots = [...this.upstreamRoots];

    const wsHints = loadActiveWorkspaceHints(this.dataDir);
    const fallbackRoots = [...wsHints.allRoots];
    const crossSessionAmbiguous = wsHints.sessions.length > 1 && wsHints.allRoots.length > 1;
    if (fallbackRoots.length === 0) {
      const procCwd = process.cwd();
      const home = homedir();
      if (procCwd && procCwd !== dirname(procCwd) && !pathsEqual(procCwd, home)) {
        const inferredFromCwd = inferProjectRootFromPath(procCwd, { excludeNonJvmIdeaOnly: true });
        if (inferredFromCwd) {
          const canonCwdRoot = canonicalizePath(inferredFromCwd);
          if (canonCwdRoot) {
            fallbackRoots.push(canonCwdRoot);
          }
        }
      }
    }

    // Strict priority layers: higher layers MUST NEVER silently fall back to lower layers
    let activeLayer;
    if (explicitProjectPath) {
      activeLayer = {
        kind: 'explicit',
        label: 'projectPath',
        matchCandidates: [explicitProjectPath],
        inferredRoots: [],
        displayCandidates: [explicitProjectPath],
      };
    } else if (uniqueArgFiles.length > 0) {
      activeLayer = {
        kind: 'argHints',
        label: 'file arguments',
        matchCandidates: uniqueArgFiles,
        inferredRoots: uniqueArgRoots,
        displayCandidates: uniqueArgRoots.length > 0 ? uniqueArgRoots : uniqueArgFiles,
      };
    } else if (upstreamRoots.length > 0) {
      activeLayer = {
        kind: 'upstreamRoots',
        label: 'workspace roots',
        matchCandidates: upstreamRoots,
        inferredRoots: [],
        displayCandidates: upstreamRoots,
      };
    } else {
      activeLayer = {
        kind: 'fallback',
        label: 'fallback workspace hints',
        matchCandidates: fallbackRoots,
        inferredRoots: [],
        displayCandidates: fallbackRoots,
        crossSessionAmbiguous,
      };
    }

    return {
      explicitProjectPath,
      argFilePaths: uniqueArgFiles,
      argInferredRoots: uniqueArgRoots,
      argRelativePaths: uniqueArgRelativePaths,
      upstreamRoots,
      fallbackRoots,
      activeLayer,
    };
  }

  _matchLayerAgainstOpenProjects(layer, openProjects) {
    if (!layer || layer.matchCandidates.length === 0) return [];
    const direct = matchOpenProjectRoots(openProjects, layer.matchCandidates);
    if (direct.length > 0) return direct;
    if (layer.kind === 'argHints' && layer.inferredRoots.length > 0) {
      return matchOpenProjectRoots(openProjects, layer.inferredRoots);
    }
    return [];
  }

  _selectProjectRoot(toolDef, rawArgs, resolved = this._resolveProjectCandidates(toolDef, rawArgs)) {
    const layer = resolved.activeLayer;
    if (layer.crossSessionAmbiguous) {
      return this._getProbeSentinelPath();
    }
    const freshOpen = this._getFreshOpenProjects();

    if (layer.kind === 'explicit') {
      // Only reuse a cached exact match (preserving raw symlink spelling); never rewrite
      // an explicit projectPath to a cached parent/child before IDEA confirms it is not open.
      return resolveRawOpenProjectPath(freshOpen, layer.matchCandidates[0]);
    }

    if (freshOpen.length > 0 && layer.matchCandidates.length > 0) {
      const matchedOpen = this._matchLayerAgainstOpenProjects(layer, freshOpen);
      if (matchedOpen.length === 1) {
        return resolveRawOpenProjectPath(freshOpen, matchedOpen[0]);
      }
      if (matchedOpen.length > 1) {
        return this._getProbeSentinelPath();
      }
    }

    if (layer.kind === 'argHints') {
      const roots = layer.inferredRoots.length > 0 ? layer.inferredRoots : layer.matchCandidates;
      return roots.length === 1 ? roots[0] : this._getProbeSentinelPath();
    }
    if (layer.kind === 'upstreamRoots') {
      if (layer.matchCandidates.length === 1) {
        return inferProjectRootFromPath(layer.matchCandidates[0]) || layer.matchCandidates[0];
      }
      return this._getProbeSentinelPath();
    }
    // Multi-session-safe fallback: never omit projectPath when fallbackRoots exist,
    // otherwise IDEA with 1 open project would silently execute against the wrong project.
    if (layer.matchCandidates.length === 1) {
      return layer.matchCandidates[0];
    }
    if (layer.matchCandidates.length > 1) {
      return this._getProbeSentinelPath();
    }
    return '';
  }

  async callCuratedTool(toolName, rawArgs = {}, options = {}) {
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

    if (toolDef.validateArgs) {
      const validationErr = toolDef.validateArgs(rawArgs || {});
      if (validationErr) {
        return {
          isError: true,
          content: [{ type: 'text', text: `[agy-idea] ${validationErr}` }],
        };
      }
    }

    const callCloseEpoch = this._closeEpoch;
    let client = await this.ensureIdeaClient();
    if (!client) {
      const explicitUrl = String(this.env.AGY_IDEA_MCP_URL || '').trim();
      if (explicitUrl) {
        try {
          validateStreamUrl(explicitUrl, { env: this.env });
        } catch (urlErr) {
          return {
            isError: true,
            content: [{ type: 'text', text: `[agy-idea] ${urlErr.message}` }],
          };
        }
      }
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

    const deadlineMs = Number.isFinite(options?.deadlineMs) ? options.deadlineMs : null;
    const probeSentinel = this._getProbeSentinelPath();
    const staleRootsResult = () => ({
      isError: true,
      content: [
        {
          type: 'text',
          text: '[agy-idea] Workspace roots changed and the host has not yet returned the updated roots/list. Retry shortly or pass explicit `projectPath`.',
        },
      ],
    });
    const needsFreshUpstreamRoots = (resolved) => (
      resolved.activeLayer.kind !== 'explicit'
      && (resolved.activeLayer.kind !== 'argHints' || resolved.argRelativePaths.length > 0)
    );
    const getRelativeBaseRoot = (resolved, projectRoot = '') => {
      if (resolved.explicitProjectPath) {
        return resolved.explicitProjectPath;
      }
      if (
        !this.upstreamRootsStale
        && resolved.upstreamRoots.length === 1
        && (
          resolved.activeLayer.kind === 'upstreamRoots'
          || (
            resolved.activeLayer.kind === 'argHints'
            && (
              !projectRoot
              || isSubpathOrEqual(projectRoot, resolved.upstreamRoots[0])
              || isSubpathOrEqual(resolved.upstreamRoots[0], projectRoot)
            )
          )
        )
      ) {
        return { root: resolved.upstreamRoots[0], implicit: true };
      }
      if (
        !this.upstreamRootsStale
        && resolved.activeLayer.kind === 'fallback'
        && !resolved.activeLayer.crossSessionAmbiguous
        && resolved.fallbackRoots.length === 1
      ) {
        return { root: resolved.fallbackRoots[0], implicit: true };
      }
      return '';
    };

    const initialResolved = this._resolveProjectCandidates(toolDef, rawArgs);
    if (this.upstreamRootsStale && needsFreshUpstreamRoots(initialResolved)) {
      return staleRootsResult();
    }

    const executeWithRoot = async (
      activeClient,
      projectRoot,
      { probeFirstOnBatch = false, relativeBaseRoot = '' } = {},
    ) => {
      const steps = toolDef.buildSteps(rawArgs || {}, projectRoot, relativeBaseRoot);
      const runOneStep = async (step) => {
        if (this._closeEpoch !== callCloseEpoch) {
          throw new Error('IDEA MCP bridge was closed during request.');
        }
        assertUpstreamToolAllowed(step.tool);
        const callArgs = { ...step.args };
        if (projectRoot && !callArgs.projectPath) {
          callArgs.projectPath = projectRoot;
        }
        const defaultTimeoutMs = LONG_RUNNING_UPSTREAM_TOOLS.has(step.tool) ? 65_000 : 35_000;
        let timeoutMs = Number.isInteger(callArgs.timeout)
          ? Math.max(callArgs.timeout + 5_000, 10_000)
          : defaultTimeoutMs;
        if (deadlineMs !== null) {
          timeoutMs = Math.max(500, Math.min(timeoutMs, deadlineMs - Date.now()));
        }
        const res = await activeClient.callTool(step.tool, callArgs, timeoutMs);
        return { step, tool: step.tool, res };
      };

      const isBatchExecution = Boolean(
        toolDef.batchable && (steps.length > 1 || steps[0]?.meta?.isBatch === true),
      );
      if (isBatchExecution) {
        const runBatchStep = async (step) => {
          try {
            return await runOneStep(step);
          } catch (err) {
            if (isRecoverableConnectionError(err)) {
              throw err;
            }
            return {
              step,
              tool: step.tool,
              res: {
                isError: true,
                content: [{ type: 'text', text: err?.message || `Upstream ${step.tool} call failed` }],
              },
            };
          }
        };

        let stepResults;
        if (probeFirstOnBatch && steps.length > 1) {
          const first = await runBatchStep(steps[0]);
          if (first.res?.isError && isNoSuitableProjectError(first.res)) {
            return { failedStep: first.res, stepResults: [first] };
          }
          const rest = await runWithConcurrency(steps.slice(1), BATCH_CONCURRENCY, runBatchStep);
          stepResults = [first, ...rest];
        } else {
          stepResults = await runWithConcurrency(steps, BATCH_CONCURRENCY, runBatchStep);
        }
        const projectErrStep = stepResults.find((item) => item.res?.isError && isNoSuitableProjectError(item.res));
        if (projectErrStep) {
          return { failedStep: projectErrStep.res, stepResults };
        }
        return { failedStep: null, stepResults };
      }

      const stepResults = [];
      for (const step of steps) {
        const entry = await runOneStep(step);
        stepResults.push(entry);
        if (entry.res?.isError) {
          return { failedStep: entry.res, stepResults };
        }
      }
      return { failedStep: null, stepResults };
    };

    let initialRoot = this._selectProjectRoot(toolDef, rawArgs, initialResolved);
    let initialRelativeBaseRoot = getRelativeBaseRoot(initialResolved, initialRoot);
    let fellBackToBaseRoot = false;
    if (
      initialRoot
      && initialRoot !== probeSentinel
      && findOutOfProjectRelativeTargets(initialRelativeBaseRoot, initialRoot, initialResolved.argRelativePaths).length > 0
    ) {
      const baseRoot = typeof initialRelativeBaseRoot === 'string'
        ? initialRelativeBaseRoot
        : (initialRelativeBaseRoot?.root || '');
      if (baseRoot && !pathsEqual(baseRoot, initialRoot)) {
        initialRoot = baseRoot;
        initialRelativeBaseRoot = getRelativeBaseRoot(initialResolved, initialRoot);
        fellBackToBaseRoot = true;
      }
    }
    let activeRoot = initialRoot;
    const probeFirstOnBatch =
      !initialRoot
      || initialRoot === probeSentinel
      || fellBackToBaseRoot
      || (!initialResolved.explicitProjectPath && this._getFreshOpenProjects().length === 0);
    const plannedSteps = toolDef.buildSteps(rawArgs || {}, initialRoot, initialRelativeBaseRoot);
    const canReplayOnDisconnect = plannedSteps.every((s) => !NON_IDEMPOTENT_UPSTREAM_TOOLS.has(s.tool));
    let outcome;
    try {
      outcome = await executeWithRoot(client, initialRoot, {
        probeFirstOnBatch,
        relativeBaseRoot: initialRelativeBaseRoot,
      });
    } catch (connErr) {
      if (!isRecoverableConnectionError(connErr)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `[agy-idea] IDEA MCP call failed: ${connErr.message}` }],
        };
      }
      // Connection dropped or IDEA changed port — gracefully retire failed client without killing healthy sibling requests
      if (this.client === client) {
        this._retireClient(client);
      }
      if (this._closeEpoch !== callCloseEpoch) {
        return {
          isError: true,
          content: [{ type: 'text', text: '[agy-idea] IDEA MCP bridge was closed during request.' }],
        };
      }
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
      if (deadlineMs !== null && deadlineMs - Date.now() < 600) {
        return {
          isError: true,
          content: [{ type: 'text', text: `[agy-idea] IDEA MCP reconnect skipped: time budget exhausted (${connErr.message}).` }],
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
        outcome = await executeWithRoot(client, initialRoot, {
          probeFirstOnBatch,
          relativeBaseRoot: initialRelativeBaseRoot,
        });
      } catch (retryErr) {
        return {
          isError: true,
          content: [{ type: 'text', text: `[agy-idea] IDEA MCP call failed: ${retryErr.message}` }],
        };
      }
    }

    // Self-healing retry when multiple projects, symlinks, or nested module roots cause noSuitableProjectError
    const endpointHint = client?.endpointUrl ? ` on ${client.endpointUrl}` : '';
    if (outcome.failedStep && isNoSuitableProjectError(outcome.failedStep)) {
      const openProjects = extractOpenProjectsFromError(outcome.failedStep);
      this._setKnownOpenProjects(openProjects);
      if (openProjects.length > 0) {
        const resolved = this._resolveProjectCandidates(toolDef, rawArgs);
        const layer = resolved.activeLayer;
        if (this.upstreamRootsStale && needsFreshUpstreamRoots(resolved)) {
          return staleRootsResult();
        }
        const layerMatches = this._matchLayerAgainstOpenProjects(layer, openProjects);
        const matchedCanon = !layer.crossSessionAmbiguous && layerMatches.length === 1 ? layerMatches[0] : '';
        const ambiguousMatches = layerMatches.length > 1 ? layerMatches : [];

        const targetProjectPath = resolveRawOpenProjectPath(openProjects, matchedCanon);
        if (targetProjectPath && targetProjectPath !== initialRoot) {
          const retryRelativeBaseRoot = getRelativeBaseRoot(resolved, targetProjectPath);
          const outsideTargets = findOutOfProjectRelativeTargets(
            retryRelativeBaseRoot,
            targetProjectPath,
            resolved.argRelativePaths,
          );
          if (outsideTargets.length > 0) {
            const baseRoot = typeof retryRelativeBaseRoot === 'string'
              ? retryRelativeBaseRoot
              : (retryRelativeBaseRoot?.root || '');
            const preview = outsideTargets.slice(0, 3).map((t) => t.raw).join(', ');
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text:
                    `[agy-idea] Target path(s) (${preview}) resolve under "${baseRoot}" outside open IntelliJ IDEA project "${targetProjectPath}". `
                    + `Refusing to reroute to the nested project to avoid operating on a different file. `
                    + `Open "${baseRoot}" in IntelliJ IDEA${endpointHint} and retry`
                    + ` (currently open: ${openProjects.join(', ')}).`,
                },
              ],
            };
          }
          if (this._closeEpoch !== callCloseEpoch) {
            return {
              isError: true,
              content: [{ type: 'text', text: '[agy-idea] IDEA MCP bridge was closed during request.' }],
            };
          }
          if (deadlineMs !== null && deadlineMs - Date.now() < 400) {
            return {
              isError: true,
              content: [{ type: 'text', text: '[agy-idea] IDEA MCP retry skipped: time budget exhausted.' }],
            };
          }
          try {
            activeRoot = targetProjectPath;
            outcome = await executeWithRoot(client, targetProjectPath, {
              probeFirstOnBatch: false,
              relativeBaseRoot: retryRelativeBaseRoot,
            });
          } catch (err) {
            return {
              isError: true,
              content: [{ type: 'text', text: `[agy-idea] IDEA MCP retry failed: ${err.message}` }],
            };
          }
        } else if (ambiguousMatches.length > 1) {
          const scopePrefix = layer.kind === 'argHints'
            ? 'File arguments span multiple open IntelliJ IDEA projects'
            : (layer.kind === 'upstreamRoots'
              ? 'Multiple workspace roots match open IntelliJ IDEA projects'
              : (layer.kind === 'explicit'
                ? 'Provided `projectPath` contains multiple open IntelliJ IDEA projects'
                : 'Multiple active workspaces match open IntelliJ IDEA projects'));
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  `[agy-idea] ${scopePrefix} `
                  + `(matched: ${ambiguousMatches.join(', ')}). `
                  + `Pass explicit \`projectPath\` to avoid querying the wrong project. `
                  + `Currently open IDEA project(s)${endpointHint}: ${openProjects.join(', ')}.`,
              },
            ],
          };
        } else if (!targetProjectPath) {
          if (layer.kind !== 'fallback') {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text:
                    `[agy-idea] Target workspace is not open in IntelliJ IDEA${endpointHint} `
                    + `(resolved candidate(s) from ${layer.label}: ${layer.displayCandidates.join(', ')}). `
                    + `Currently open IDEA project(s): ${openProjects.join(', ')}. `
                    + `Open this project in IDEA, pass explicit \`projectPath\`, or set \`AGY_IDEA_MCP_URL\` if it is open in another IDE instance.`,
                },
              ],
            };
          }
          const fallbackNote = layer.crossSessionAmbiguous
            ? `multiple active sessions span different workspaces: ${layer.displayCandidates.join(', ')}`
            : (layer.displayCandidates.length > 0
              ? `fallback candidate(s): ${layer.displayCandidates.join(', ')}`
              : 'no active JVM workspace hint recorded');
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  `[agy-idea] Could not auto-determine target IntelliJ IDEA project `
                  + `(no explicit \`projectPath\` or workspace roots; ${fallbackNote}). `
                  + `Currently open IDEA project(s)${endpointHint}: ${openProjects.join(', ')}. `
                  + `Pass explicit \`projectPath\` and retry (or set \`AGY_IDEA_MCP_URL\` if open in another IDE instance).`,
              },
            ],
          };
        }
      } else if (initialRoot === probeSentinel) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `[agy-idea] No open IntelliJ IDEA project found${endpointHint}. Open the project in IDEA, pass explicit \`projectPath\`, or set \`AGY_IDEA_MCP_URL\` if it is open in another IDE instance.`,
            },
          ],
        };
      }
    }

    if (outcome.failedStep) {
      if (activeRoot === probeSentinel) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `[agy-idea] No open IntelliJ IDEA project found${endpointHint}. Open the project in IDEA, pass explicit \`projectPath\`, or set \`AGY_IDEA_MCP_URL\` if it is open in another IDE instance.`,
            },
          ],
        };
      }
      return outcome.failedStep;
    }

    if (toolDef.formatResult) {
      return toolDef.formatResult(outcome.stepResults, rawArgs || {});
    }

    if (outcome.stepResults.length === 1) {
      return outcome.stepResults[0].res;
    }

    // Merge multi-step tool results cleanly (e.g., idea_debug_stack)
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
    this._closeEpoch++;
    const current = this.client;
    this.client = null;
    const toClose = [...this._retiredClients];
    this._retiredClients.clear();
    if (current) {
      toClose.push(current);
    }
    await Promise.all(toClose.map((c) => c.close().catch(() => {})));
  }
}

export function startStdioMcpServer({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  rootsTimeoutMs = 300,
} = {}) {
  const router = new IdeaBridgeRouter({ env });
  let framingMode = null; // 'ndjson' | 'content-length'
  let rawBuffer = Buffer.alloc(0);
  let upstreamSupportsRoots = false;
  let nextServerReqId = 1;
  let lastAppliedRootsSeq = 0;
  let staleRootsUntilSeq = 0;
  let inFlight = 0;
  let inputEnded = false;
  let shutdownStarted = false;
  let pendingRootsPromise = null;
  const pendingUpstreamRequests = new Map();
  const pendingRootsHandlers = new Map();

  output.on('error', () => {
    // Ignore EPIPE / closed downstream pipe gracefully
  });

  const writeMessage = (obj) => {
    try {
      const json = JSON.stringify(obj);
      if (framingMode === 'content-length') {
        const byteLen = Buffer.byteLength(json, 'utf-8');
        output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
      } else {
        output.write(`${json}\n`);
      }
    } catch {
      // Ignore write failures on closed output stream
    }
  };

  const requestUpstreamRoots = () => {
    if (!upstreamSupportsRoots) return 0;
    const seq = nextServerReqId++;
    const reqId = `agy_idea_roots_${seq}`;
    let resolveRoots;
    const rootsPromise = new Promise((resolve) => {
      resolveRoots = resolve;
    });
    const finishRoots = () => {
      const entry = pendingRootsHandlers.get(reqId);
      if (!entry) return;
      pendingRootsHandlers.delete(reqId);
      clearTimeout(entry.timer);
      if (pendingRootsPromise === rootsPromise) {
        pendingRootsPromise = null;
      }
      resolveRoots();
    };
    // Only unblock waiting tools/call on timeout; keep pendingUpstreamRequests so late responses still update roots
    const timer = setTimeout(() => {
      finishRoots();
    }, rootsTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    if (pendingUpstreamRequests.size >= 64) {
      const oldestKey = pendingUpstreamRequests.keys().next().value;
      if (oldestKey !== undefined) pendingUpstreamRequests.delete(oldestKey);
    }
    pendingUpstreamRequests.set(reqId, { kind: 'roots/list', seq });
    pendingRootsHandlers.set(reqId, { seq, timer, finish: finishRoots });
    pendingRootsPromise = rootsPromise;
    writeMessage({
      jsonrpc: '2.0',
      id: reqId,
      method: 'roots/list',
      params: {},
    });
    return seq;
  };

  const handleIncomingMessage = async (msg) => {
    if (!msg || typeof msg !== 'object') return;

    // Handle response to our upstream request (e.g. roots/list)
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = pendingUpstreamRequests.get(msg.id);
      pendingUpstreamRequests.delete(msg.id);
      if (pending?.kind === 'roots/list') {
        if (pending.seq > lastAppliedRootsSeq) {
          lastAppliedRootsSeq = pending.seq;
          router.setUpstreamRoots(Array.isArray(msg.result?.roots) ? msg.result.roots : []);
          if (lastAppliedRootsSeq < staleRootsUntilSeq) {
            router.markUpstreamRootsStale();
          } else {
            for (const entry of [...pendingRootsHandlers.values()]) {
              if (entry.seq <= lastAppliedRootsSeq) {
                entry.finish();
              }
            }
          }
        }
        pendingRootsHandlers.get(msg.id)?.finish();
      }
      return;
    }

    // Handle notifications from upstream client
    if (msg.id === undefined) {
      if (msg.method === 'notifications/initialized') {
        requestUpstreamRoots();
      } else if (msg.method === 'notifications/roots/list_changed') {
        const seq = requestUpstreamRoots();
        if (seq > 0) {
          staleRootsUntilSeq = seq;
          router.markUpstreamRootsStale();
        }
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
        if (pendingRootsPromise && !(typeof toolArgs.projectPath === 'string' && toolArgs.projectPath.trim())) {
          const waitDeadline = Date.now() + rootsTimeoutMs;
          while (pendingRootsPromise && !shutdownStarted && Date.now() < waitDeadline) {
            const current = pendingRootsPromise;
            await current;
            if (pendingRootsPromise === current) break;
          }
          if (shutdownStarted) return;
        }
        const result = await router.callCuratedTool(toolName, toolArgs);
        if (shutdownStarted && input !== process.stdin) return;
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

  const cleanupPendingRoots = () => {
    for (const entry of [...pendingRootsHandlers.values()]) {
      entry.finish();
    }
  };

  const finalizeShutdown = () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    cleanupPendingRoots();
    router.close().finally(() => {
      if (input !== process.stdin) return;
      if (output.destroyed || output.writableEnded) {
        process.exit(0);
        return;
      }
      let exited = false;
      const exitNow = () => {
        if (exited) return;
        exited = true;
        clearTimeout(forceExit);
        process.exit(0);
      };
      const forceExit = setTimeout(exitNow, 250);
      if (typeof forceExit.unref === 'function') forceExit.unref();
      try {
        output.write('', exitNow);
      } catch {
        exitNow();
      }
    });
  };

  const dispatchIncomingMessage = (parsed) => {
    inFlight++;
    Promise.resolve()
      .then(() => handleIncomingMessage(parsed))
      .catch(() => {
        // Prevent unhandled rejections from crashing the stdio MCP bridge
      })
      .finally(() => {
        inFlight--;
        if (inputEnded && inFlight === 0) {
          finalizeShutdown();
        }
      });
  };

  const stripLeadingAsciiWhitespace = (buf) => {
    let i = 0;
    while (i < buf.length && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) {
      i++;
    }
    return i === 0 ? buf : buf.subarray(i);
  };

  const drainBuffer = () => {
    while (rawBuffer.length > 0) {
      if (!framingMode) {
        rawBuffer = stripLeadingAsciiWhitespace(rawBuffer);
        if (rawBuffer.length === 0) return;
        const firstByte = rawBuffer[0];
        if (firstByte === 0x7b /* { */ || firstByte === 0x5b /* [ */) {
          framingMode = 'ndjson';
        } else {
          const nlIdx = rawBuffer.indexOf('\n');
          if (nlIdx === -1) return; // Wait for full first line so split "Content-" headers are not misclassified
          const firstLine = rawBuffer.subarray(0, nlIdx).toString('utf-8').trim();
          framingMode = /^[a-zA-Z0-9-]+:\s*/.test(firstLine) ? 'content-length' : 'ndjson';
        }
      }

      if (framingMode === 'content-length') {
        const crlfEnd = rawBuffer.indexOf('\r\n\r\n');
        const lfEnd = rawBuffer.indexOf('\n\n');
        let sepPos = -1;
        let sepLen = 0;
        if (crlfEnd !== -1 && (lfEnd === -1 || crlfEnd < lfEnd)) {
          sepPos = crlfEnd;
          sepLen = 4;
        } else if (lfEnd !== -1) {
          sepPos = lfEnd;
          sepLen = 2;
        }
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
          dispatchIncomingMessage(parsed);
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
          dispatchIncomingMessage(parsed);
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

  input.on('end', () => {
    inputEnded = true;
    if (inFlight === 0) {
      finalizeShutdown();
    }
  });
  if (input === process.stdin) {
    process.on('SIGINT', finalizeShutdown);
    process.on('SIGTERM', finalizeShutdown);
  }

  return {
    router,
    close: () => {
      shutdownStarted = true;
      cleanupPendingRoots();
      return router.close();
    },
  };
}

const isMain = Boolean(process.argv[1] && pathsEqual(process.argv[1], fileURLToPath(import.meta.url)));
if (isMain) {
  startStdioMcpServer();
}
