import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isVirtualIdePath, resolveDataDir, toProjectRelativePath } from './discovery.mjs';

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
  description: 'Optional IntelliJ project root path. Auto-inferred from workspace or file path when omitted.',
};

function cleanUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function normalizePathArray(projectRoot, arr) {
  if (!Array.isArray(arr)) return undefined;
  return arr
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => toProjectRelativePath(projectRoot, item));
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
    extractPathHints(args) {
      if (Array.isArray(args?.files)) return args.files;
      if (typeof args?.filePath === 'string') return [args.filePath];
      return [];
    },
    buildSteps(args, projectRoot) {
      const rawFiles = Array.isArray(args?.files)
        ? args.files
        : (typeof args?.filePath === 'string' ? [args.filePath] : []);
      const files = normalizePathArray(projectRoot, rawFiles) || [];
      const minSeverity = args?.min_severity === 'warning' ? 'warning' : 'error';
      return [
        {
          tool: 'lint_files',
          args: cleanUndefined({
            files,
            min_severity: minSeverity,
            timeout: Number.isInteger(args?.timeout) ? args.timeout : 10_000,
          }),
        },
      ];
    },
  },
  {
    name: 'idea_read_decompiled',
    upstreamTool: 'read_file',
    description:
      'Read Fernflower-decompiled Java/Kotlin bytecode from external JARs or JDK modules (`jar://...`, `jrt://...`, or `/path/to/lib.jar!/pkg/Foo.class` returned by `idea_search_symbol`). Do NOT use for local workspace files — use native `read_file` instead.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Archive/JDK virtual path (`jar://...`, `jrt://...`, or `/path/to/foo.jar!/pkg/Bar.class`).',
        },
        offset: {
          type: 'integer',
          description: '1-based starting line number (default: 1).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of lines to read.',
        },
        projectPath: PROJECT_PATH_PROP,
      },
      required: ['file_path'],
    },
    extractPathHints(args) {
      const p = args?.file_path || args?.filePath;
      return typeof p === 'string' && !isVirtualIdePath(p) ? [p] : [];
    },
    buildSteps(args, projectRoot) {
      const rawPath = String(args?.file_path || args?.filePath || '').trim();
      const normalizedPath = isVirtualIdePath(rawPath)
        ? rawPath
        : toProjectRelativePath(projectRoot, rawPath);
      const offsetVal = Number.isInteger(args?.offset)
        ? Math.max(1, args.offset)
        : undefined;
      return [
        {
          tool: 'read_file',
          args: cleanUndefined({
            file_path: normalizedPath,
            offset: offsetVal,
            limit: Number.isInteger(args?.limit) ? args.limit : undefined,
          }),
        },
      ];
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
    buildSteps(args, projectRoot) {
      return [
        {
          tool: 'get_symbol_info',
          args: {
            filePath: toProjectRelativePath(projectRoot, args?.filePath),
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
    description:
      'Search classes, interfaces, methods, or fields via IntelliJ symbol index. Set `include_external: true` to locate Maven/Gradle dependency or JDK symbols (`jar://` / `jrt://` paths can then be passed to `idea_read_decompiled`).',
    inputSchema: {
      type: 'object',
      properties: {
        q: {
          type: 'string',
          description: 'Symbol name or CamelHump query (e.g. "OrderService", "AbstractBeanFactory").',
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
          description: 'Maximum results to return (default: 20).',
        },
        projectPath: PROJECT_PATH_PROP,
      },
      required: ['q'],
    },
    extractPathHints(args) {
      return Array.isArray(args?.paths) ? args.paths : [];
    },
    buildSteps(args, projectRoot) {
      return [
        {
          tool: 'search_symbol',
          args: cleanUndefined({
            q: String(args?.q || ''),
            paths: normalizePathArray(projectRoot, args?.paths),
            include_external: typeof args?.include_external === 'boolean' ? args.include_external : undefined,
            limit: Number.isInteger(args?.limit) ? args.limit : undefined,
          }),
        },
      ];
    },
  },
  {
    name: 'idea_call_hierarchy',
    upstreamTool: 'analyze_calls',
    description:
      'Analyze incoming callers or outgoing callees of a JVM symbol via IntelliJ PSI hierarchy (accurately resolves interface implementations, overrides, and constructors).',
    inputSchema: {
      type: 'object',
      properties: {
        symbolFqn: {
          type: 'string',
          description: 'Fully qualified symbol name (e.g. "com.example.OrderService#createOrder" or class FQN).',
        },
        analysisKind: {
          type: 'string',
          enum: ['INCOMING_CALLS', 'OUTGOING_CALLS'],
          description: '"INCOMING_CALLS" (who calls this) or "OUTGOING_CALLS" (what this calls).',
        },
        depth: {
          type: 'integer',
          description: 'Call tree traversal depth (default: 2).',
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
          description: 'Optional subtree path for pagination.',
        },
        childOffset: {
          type: 'integer',
          description: 'Optional child offset for pagination.',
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
    buildSteps(args, projectRoot) {
      const rawPath = args?.pathInProject || args?.filePath || '';
      return [
        {
          tool: 'rename_refactoring',
          args: {
            pathInProject: toProjectRelativePath(projectRoot, rawPath),
            symbolName: String(args?.symbolName || ''),
            newName: String(args?.newName || ''),
          },
        },
      ];
    },
  },
  {
    name: 'idea_reformat',
    upstreamTool: 'reformat_file',
    description:
      'Format specified files according to the project Code Style / `.editorconfig` in IntelliJ IDEA.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'File paths (absolute or project-relative) to reformat.',
        },
        projectPath: PROJECT_PATH_PROP,
      },
      required: ['files'],
    },
    extractPathHints(args) {
      return Array.isArray(args?.files) ? args.files : [];
    },
    buildSteps(args, projectRoot) {
      return [
        {
          tool: 'reformat_file',
          args: {
            files: normalizePathArray(projectRoot, args?.files) || [],
          },
        },
      ];
    },
  },
  {
    name: 'idea_run_configurations',
    upstreamTool: 'get_run_configurations',
    description:
      'List shared/saved Run Configurations in IntelliJ, or pass `filePath` to discover runnable gutter entry lines (e.g. individual JUnit `@Test` methods or `main` methods) in a file.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Optional file path to inspect runnable test/main entry lines.',
        },
        projectPath: PROJECT_PATH_PROP,
      },
    },
    extractPathHints(args) {
      return typeof args?.filePath === 'string' ? [args.filePath] : [];
    },
    buildSteps(args, projectRoot) {
      return [
        {
          tool: 'get_run_configurations',
          args: cleanUndefined({
            filePath: typeof args?.filePath === 'string' && args.filePath.trim()
              ? toProjectRelativePath(projectRoot, args.filePath)
              : undefined,
          }),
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
      if (typeof args?.filePath === 'string') hints.push(args.filePath);
      if (typeof args?.workingDirectory === 'string' && isAbsolute(args.workingDirectory)) {
        hints.push(args.workingDirectory);
      }
      return hints;
    },
    buildSteps(args, projectRoot) {
      return [
        {
          tool: 'execute_run_configuration',
          args: cleanUndefined({
            configurationName: typeof args?.configurationName === 'string' ? args.configurationName : undefined,
            filePath: typeof args?.filePath === 'string' && args.filePath.trim()
              ? toProjectRelativePath(projectRoot, args.filePath)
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
    buildSteps(args, projectRoot) {
      return [
        {
          tool: 'build_project',
          args: cleanUndefined({
            rebuild: typeof args?.rebuild === 'boolean' ? args.rebuild : undefined,
            filesToRebuild: normalizePathArray(projectRoot, args?.filesToRebuild),
            timeout: Number.isInteger(args?.timeout) ? args.timeout : undefined,
          }),
        },
      ];
    },
  },
  {
    name: 'idea_open_editors',
    upstreamTool: 'get_all_open_file_paths',
    description:
      'Get the currently active editor file and all open editor tabs in IntelliJ IDEA (optionally pass `filePath` to focus/open a file in IDEA first).',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Optional file path to open/focus in IntelliJ editor before listing open tabs.',
        },
        projectPath: PROJECT_PATH_PROP,
      },
    },
    extractPathHints(args) {
      return typeof args?.filePath === 'string' ? [args.filePath] : [];
    },
    buildSteps(args, projectRoot) {
      const steps = [];
      if (typeof args?.filePath === 'string' && args.filePath.trim()) {
        steps.push({
          tool: 'open_file_in_editor',
          args: {
            filePath: toProjectRelativePath(projectRoot, args.filePath),
          },
        });
      }
      steps.push({
        tool: 'get_all_open_file_paths',
        args: {},
      });
      return steps;
    },
  },
  {
    name: 'idea_project_structure',
    upstreamTool: 'get_project_modules',
    description:
      'Query IntelliJ project modules (and optionally resolved Maven/Gradle module dependencies when `includeDependencies: true`).',
    inputSchema: {
      type: 'object',
      properties: {
        includeDependencies: {
          type: 'boolean',
          description: 'Also fetch resolved project dependencies list (default: false).',
        },
        projectPath: PROJECT_PATH_PROP,
      },
    },
    extractPathHints() {
      return [];
    },
    buildSteps(args) {
      const steps = [{ tool: 'get_project_modules', args: {} }];
      if (args?.includeDependencies === true) {
        steps.push({ tool: 'get_project_dependencies', args: {} });
      }
      return steps;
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
      return typeof args?.filePath === 'string' ? [args.filePath] : [];
    },
    buildSteps(args, projectRoot) {
      return [
        {
          tool: 'xdebug_start_debugger_session',
          args: cleanUndefined({
            configurationName: args?.configurationName,
            filePath: typeof args?.filePath === 'string' ? toProjectRelativePath(projectRoot, args.filePath) : undefined,
            line: Number.isInteger(args?.line) ? args.line : undefined,
            timeout: Number.isInteger(args?.timeout) ? args.timeout : undefined,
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
    buildSteps(args, projectRoot) {
      const relFile = typeof args?.filePath === 'string' && args.filePath.trim()
        ? toProjectRelativePath(projectRoot, args.filePath)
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
  const cfgPath = join(dataDir, 'config.json');
  try {
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf-8'));
      if (cfg?.debugger === true || cfg?.debugger === 'core') return 'core';
    }
  } catch {
    // ignore invalid user config
  }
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
