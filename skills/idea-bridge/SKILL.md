---
name: idea-bridge
description: >-
  Workflow guide for Java, Kotlin, and JVM projects bridged to IntelliJ IDEA via
  `agy-idea`: fast in-memory PSI diagnostics, Fernflower JAR/JDK decompilation,
  accurate call hierarchies, safe cross-module rename refactoring, and single-method
  JUnit execution. Activate whenever working on `.java`, `.kt`, `.kts`, `.scala`,
  or Maven/Gradle projects, or when the user mentions IntelliJ IDEA.
---

# IntelliJ IDEA Smart Bridge (`agy-idea`)

When working in a Java, Kotlin, or JVM workspace with IntelliJ IDEA (2026.2+) running, use the `idea_*` MCP tools for **semantic PSI intelligence** while keeping all normal code edits on Antigravity's native tools.

## Golden Rules

1. **Always edit local files with native `edit_file` / `write_file`**
   - Never look for patch/write tools inside IDEA. Native file tools preserve user diff review and `Agy Diff` turn rewind checkpoints.
   - Only use `idea_rename_symbol` or `idea_reformat` when performing cross-module symbol renames or `.editorconfig` / IDEA Code Style formatting.

2. **Prefer `idea_diagnostics` over slow `mvn compile` / `gradle classes`**
   - After non-trivial Java/Kotlin edits, check compilation and type errors in milliseconds with `idea_diagnostics(files: [...])` instead of spawning a 30–60s Maven/Gradle JVM process.
   - Note: `agy-idea` also runs an automatic `Stop` hook that checks modified JVM files via IDEA's in-memory compiler before finishing a turn.
   - Only call `idea_build_project` when you specifically need **annotation processors or code generators** (Lombok, MapStruct, QueryDSL, Protobuf) to emit generated classes, or for final cross-module verification.

3. **Inspect third-party JARs and JDK classes via `idea_search_symbol` + `idea_read_decompiled`**
   - Never guess library method signatures or Spring/Dubbo/Netty/JDK internals.
   - Step 1: Call `idea_search_symbol(q: "ClassName", include_external: true)` to get the exact `jar://...` or `jrt://...` path.
   - Step 2: Pass that virtual path to `idea_read_decompiled(file_path: "jar://...")` to read clean Fernflower-decompiled source code.
   - For ordinary workspace source files, always use Antigravity's native `read_file`.

4. **Use PSI call hierarchy instead of text grep for polymorphic JVM code**
   - Text search misses interface implementations, abstract method overrides, overloaded methods, and Lombok/Kotlin synthesized accessors.
   - Use `idea_call_hierarchy(symbolFqn, analysisKind: "INCOMING_CALLS" | "OUTGOING_CALLS")` and `idea_symbol_info(filePath, line, column)` for exact type and call-graph resolution.

5. **Run single JUnit `@Test` methods directly**
   - Use `idea_run_configurations(filePath: "...")` to discover runnable gutter lines in a test class, then call `idea_execute_run(filePath: "...", line: <line>)` to run a single test method using IDEA's already-resolved classpath and environment.

6. **Graceful fallback when IDEA is closed**
   - If any `idea_*` tool reports that IntelliJ IDEA MCP Server is unreachable (or the project is not open in IDEA), proceed seamlessly using native Antigravity tools (`run_command`, `read_file`, etc.). If the user explicitly asked for IDEA integration, remind them once to enable **Settings | Tools | MCP Server** (and check **Enable Brave Mode**) in IntelliJ IDEA 2026.2+.
