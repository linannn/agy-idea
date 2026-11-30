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

- **Dynamic Discovery, Multi-Project Routing & Silent Offline Mode**: Parses JetBrains `options/mcpServer.xml`, probes active `/stream` endpoints in `<300ms`, auto-injects `projectPath`, self-heals multi-window `OpenProjects` mismatches, detects disabled bundled plugins (`disabled_plugins.txt`), and sleeps silently when IDEA is closed.
- **92.7% Schema Token Reduction & Bidirectional Path Normalization**: Distills 56 raw tools (~31.2K tokens) down to **12 sanitized semantic PSI tools (~2.2K tokens)**, automatically converts workspace absolute paths into IDEA project-relative paths, and hard-blocks conflicting write/terminal tools.
- **Dedicated Fernflower Decompiler (`idea_read_decompiled`)**: Cleanly separated from native `read_file`—pair with `idea_search_symbol(include_external: true)` to inspect third-party `.jar!/` and JDK `jrt://` / `src.zip!/` classes without guessing signatures.
- **Millisecond Auto-Compile Redline Guard (`PostToolUse` + `Stop` Hooks)**: Tracks modified `.java`, `.kt`, `.kts`, `.scala`, and `.groovy` files during a turn and checks them via IDEA's in-memory PSI compiler (~330ms end-to-end, versus 40s `mvn compile`) right before the agent finishes—bouncing real compilation errors back for immediate repair with strict anti-loop caps.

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

### Core Semantic Tools (12 Tools, Enabled by Default)

| Tool | Upstream IDEA Tool | Purpose |
| --- | --- | --- |
| `idea_diagnostics` | `lint_files` | Millisecond in-memory PSI/compiler error & warning check on specific files |
| `idea_read_decompiled` | `read_file` | Read Fernflower-decompiled bytecode from `jar://`, `jrt://`, `src.zip!/`, or `.jar!/pkg/Foo.class` |
| `idea_symbol_info` | `get_symbol_info` | Quick Documentation, generic type inference & method signature at 1-based `line`/`column` |
| `idea_search_symbol` | `search_symbol` | Symbol index search (`include_external: true` locates JAR/JDK paths for `idea_read_decompiled`) |
| `idea_call_hierarchy` | `analyze_calls` | True PSI incoming/outgoing call tree across interfaces, overrides & constructors |
| `idea_rename_symbol` | `rename_refactoring` | Cross-module safe PSI rename refactoring (updates all call sites, overrides & imports) |
| `idea_reformat` | `reformat_file` | Format files using IDEA Code Style / `.editorconfig` |
| `idea_run_configurations` | `get_run_configurations` | List saved Run Configurations or discover runnable `@Test` / `main` gutter lines in a file |
| `idea_execute_run` | `execute_run_configuration` | Run a configuration or a single JUnit `@Test` method (`filePath` + `line`) and capture output |
| `idea_build_project` | `build_project` | Trigger incremental JPS/Gradle codegen (Lombok, MapStruct, QueryDSL, Protobuf) when needed |
| `idea_open_editors` | `get_all_open_file_paths` + `open_file_in_editor` | Inspect active editor & open tabs in IDEA (or focus a file in IDEA) |
| `idea_project_structure` | `get_project_modules` + `get_project_dependencies` | Query multi-module layout and resolved Maven/Gradle dependencies |

### On-Demand JVM Debugger Tools (6 Tools, Opt-In)

To keep daily context ultra-lean, debugger tools (`idea_debug_start`, `idea_debug_breakpoint`, `idea_debug_control`, `idea_debug_stack`, `idea_debug_eval`, `idea_debug_status`, mapped to IDEA's `xdebug_*` toolset) are opt-in via `$PLUGIN_DATA/config.json` (`{"debugger": true}`) or `AGY_IDEA_DEBUGGER=1`.

### Hard-Blocked Upstream Tools

`apply_patch`, `create_new_file`, `execute_terminal_command`, `list_directory_tree`, `search_text`, `search_regex`, `search_file`, `git_status`, `get_repositories`, `simulate_progress`, and `execute_tool` are permanently blocked at the gateway so all local edits flow through Antigravity's native permission & [`Agy Diff`](https://github.com/linannn/agy-diff) pipeline.

---

## Configuration (Optional)

Configure via environment variables or `$PLUGIN_DATA/config.json`:

| Variable / Key | Default | Description |
| --- | --- | --- |
| `AGY_IDEA_MCP_URL` | *(auto-discovered)* | Explicit IDEA Streamable HTTP endpoint (e.g. `http://127.0.0.1:64342/stream`) |
| `AGY_IDEA_PORTS` | `64342,64362,...` | Comma-separated candidate ports when auto-probing |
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
npm test              # Isolated 9-suite test runner + real IDEA 2026.2.1 schema contract check
npm run validate      # Run `agy plugin validate --strict .`
npm run install-plugin
```

## License

[MIT](./LICENSE)
