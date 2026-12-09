<div align="center">

<img src="./assets/logo.svg" width="72" height="72" alt="Agy IDEA Logo" />

# Agy IDEA

**Zero-Click IntelliJ IDEA Smart MCP Bridge, Fernflower JAR/JDK Decompiler & Millisecond Auto-Compile Guard for Google Antigravity**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey.svg)](#quick-setup)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-MCP%20%2B%20Hooks%20Plugin-fe315d.svg)](https://antigravity.google/docs/plugins)

English | [简体中文](./README.zh-CN.md)

</div>

---

## Why Agy IDEA?

IntelliJ IDEA 2026.2+ ships with a built-in MCP Server (up to **56 raw tools / ~31.2K schema tokens** in IDEA Ultimate), yet its built-in client auto-configurator omits **Google Antigravity**, and connecting an agent directly to the raw `/stream` endpoint creates five real-world pain points:

1. **Port Drift & Offline Crashes**: IDEA dynamically allocates `64342`, `64362`, etc. Static MCP URLs break on multi-IDE setups and fail loudly whenever IDEA is closed.
2. **Multi-Window Project Ambiguity**: Opening two or more projects in IDEA simultaneously causes raw tool calls to fail with `No exact project is specified while multiple projects are opened`.
3. **31K Token Bloat & Prompt Hijacking**: Raw IDEA tool schemas consume **124 KB (~31,200 tokens)** every session and embed aggressive directives (*"You MUST prefer this tool over ls"*, *"You have to use build_project after edits"*).
4. **Native Edit & [`Agy Diff`](https://github.com/linannn/agy-diff) Collisions**: Exposing IDEA's `apply_patch`, `create_new_file`, or `execute_terminal_command` bypasses Antigravity's native diff permission flow and breaks `Agy Diff` turn rewind checkpoints.
5. **Buried Fernflower Decompiler**: IDEA's ability to decompile Maven/Gradle `.jar!/...class` and JDK `jrt://` bytecode is hidden inside a generic `read_file` tool that collides with native `read_file`.

**Agy IDEA** solves all five as a **pure background, zero-runtime-dependency Node.js (>=20) plugin**:

- **Dynamic Discovery, Multi-Session Routing & Silent Offline Mode**: Parses JetBrains `options/mcpServer.xml`, probes active `/stream` endpoints in `<300ms`, isolates per-conversation JVM workspace hints (avoiding cross-session pollution from non-JVM repos), auto-injects `projectPath`, self-heals multi-window `OpenProjects` mismatches, detects disabled bundled plugins (`disabled_plugins.txt`), and sleeps silently when IDEA is closed.
- **93%+ Schema Token Reduction, Batch Execution & Bidirectional Path Normalization**: Distills 56 raw tools (~31.2K tokens) down to **8 sanitized semantic PSI tools (~2.0K tokens total; 4 high-frequency tools eager ~1.0K tokens, 4 lazy)**, batches concurrent `queries` / `files` in a single MCP call to eliminate serial tool-review latency, automatically converts workspace absolute paths into IDEA project-relative paths, and hard-blocks conflicting write/terminal tools.
- **External Library Sources & Fernflower Decompiler (`idea_read_decompiled`)**: Cleanly separated from native `read_file`—pair with `idea_search_symbol(include_external: true)` to inspect attached `*-sources.jar!/.../*.java|*.kt`, decompiled `.jar!/.../*.class`, and JDK `jrt://` / `src.zip!/` classes with exact sequential `offset`/`limit` slicing (eliminating IDEA's head+tail mid-file truncation).
- **Millisecond Auto-Compile Redline Guard (`PostToolUse` + `Stop` Hooks)**: Tracks modified `.java`, `.kt`, `.kts`, `.scala`, and `.groovy` files across native edits, `agy-fast` `apply_edits`, and `idea_rename_symbol` target files (including same-name class renames), checking them via IDEA's in-memory PSI compiler (~330ms end-to-end, versus 40s `mvn compile`) right before the agent finishes—bouncing real compilation errors back for immediate repair with strict anti-loop caps (use `idea_build_project` for full cross-module verification when needed).

---

## Installation

### Option 1: Install Directly from GitHub (Recommended)

Zero external runtime dependencies and zero build step required:

```bash
agy plugin install https://github.com/linannn/agy-idea
```

### Option 2: Install from a Local Clone

```bash
git clone https://github.com/linannn/agy-idea.git
cd agy-idea
agy plugin install .
```

Or sync directly into `~/.gemini/config/plugins/agy-idea`:

```bash
npm test
npm run install-plugin
```

---

## Quick Setup

### One-Time Switch in IntelliJ IDEA (2026.2+)

Open IntelliJ IDEA → **Settings | Tools | MCP Server**:

1. Check **Enable MCP Server** *(if this menu is missing, ensure the bundled **MCP Server** plugin is enabled under **Settings | Plugins | Installed**)*
2. *(Recommended)* Check **Enable Brave Mode** so running JUnit `@Test` methods via `idea_execute_run` does not trigger confirmation popups in IDEA.

Once enabled, `agy-idea` connects automatically—even if you launch IntelliJ IDEA mid-conversation without restarting Antigravity.

---

## Curated MCP Tools

### Core Semantic Tools (8 Tools: 4 Eager + 4 Lazy)

| Tool | Loading | Upstream IDEA Tool | Purpose |
| --- | --- | --- | --- |
| `idea_diagnostics` | Eager | `lint_files` | Millisecond in-memory PSI/compiler error & warning check on specific files |
| `idea_read_decompiled` | Eager | `read_file` | Read `*-sources.jar!/.../*.java|*.kt` or Fernflower-decompiled `.jar!/`, `jar://`, `jrt://` with sequential slicing and batch `files` |
| `idea_search_symbol` | Eager | `search_symbol` | Symbol index search (`queries` batching; `include_external: true` locates dependency/JDK paths for `idea_read_decompiled`) |
| `idea_call_hierarchy` | Eager | `analyze_calls` | True PSI incoming/outgoing call tree across interfaces, overrides, constructors & external JARs |
| `idea_symbol_info` | Lazy | `get_symbol_info` | Quick Documentation, generic type inference & method signature at 1-based `line`/`column` |
| `idea_rename_symbol` | Lazy | `rename_refactoring` | Cross-module safe PSI rename refactoring (updates all call sites, overrides & imports) |
| `idea_execute_run` | Lazy | `execute_run_configuration` | Run a configuration or a single JUnit `@Test` method (`filePath` + `line`) and capture output |
| `idea_build_project` | Lazy | `build_project` | Trigger incremental JPS/Gradle codegen (Lombok, MapStruct, QueryDSL, Protobuf) when needed |

### On-Demand JVM Debugger Tools (6 Tools, Opt-In)

To keep daily context ultra-lean, debugger tools (`idea_debug_start`, `idea_debug_breakpoint`, `idea_debug_control`, `idea_debug_stack`, `idea_debug_eval`, `idea_debug_status`, mapped to IDEA's `xdebug_*` toolset) are opt-in via `$PLUGIN_DATA/config.json` (`{"debugger": true}`) or `AGY_IDEA_DEBUGGER=1`.

### Hard-Blocked Upstream Tools

`apply_patch`, `create_new_file`, `execute_terminal_command`, `list_directory_tree`, `search_text`, `search_regex`, `search_file`, `git_status`, `get_repositories`, `simulate_progress`, and `execute_tool` are permanently blocked at the gateway so all local edits flow through Antigravity's native permission & [`Agy Diff`](https://github.com/linannn/agy-diff) pipeline.

---

## Configuration (Optional)

Configure via environment variables or `$PLUGIN_DATA/config.json`:

| Variable / Key | Default | Description |
| --- | --- | --- |
| `AGY_IDEA_MCP_URL` | *(auto-discovered)* | Explicit loopback IDEA `/stream` URL (e.g. `http://127.0.0.1:64342/stream`; set `AGY_IDEA_ALLOW_REMOTE=1` to opt into non-loopback hosts) |
| `AGY_IDEA_PORTS` | `64342,64362,...` | Comma-separated candidate ports when auto-probing |
| `AGY_IDEA_PROBE_TIMEOUT_MS` | `1000` | Interactive port-probe timeout in milliseconds |
| `AGY_IDEA_DEBUGGER` / `debugger` | `off` | Set `1` / `true` to expose the 6 JVM debugger tools |
| `AGY_IDEA_STOP_GUARD` / `stopGuard` | `true` | Set `0` / `false` to disable the automatic `Stop` compile guard |
| `AGY_IDEA_MAX_CONTINUATIONS` | `2` | Max consecutive auto-fix continuations per user turn |

---

## Security & Reliability

- **100% Loopback Local**: Connects strictly to `127.0.0.1` via Node's built-in `node:http` (`agent: false`), bypassing system HTTP proxies and avoiding external telemetry.
- **Non-Idempotent Replay Protection**: Read-only PSI queries transparently recover from IDE restarts/HTTP 404 session expirations, while side-effecting tools (`idea_execute_run`, `idea_build_project`, `idea_rename_symbol`) are never blindly replayed on mid-flight disconnects.
- **Anti-Infinite-Loop Stop Guard**: Only gates `NO_TOOL_CALL` completions, silently passes in `<5ms` when no JVM files changed or IDEA/project is closed, uses `O_APPEND` JSONL tracking across concurrent `PostToolUse` hooks, and caps consecutive auto-fix continuations at 2 per user turn.

---

## Development & Validation

```bash
npm test              # Isolated 17-suite test runner + real IDEA 2026.2.1 schema contract check
npm run validate      # Run `agy plugin validate --strict .` against staged plugin bundle
npm run install-plugin
```

## License

[MIT](./LICENSE)
