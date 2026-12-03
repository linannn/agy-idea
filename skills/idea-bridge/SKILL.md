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

1. **Edit local files with native `edit_file` / `write_file` or `agy-fast` `apply_edits`**
   - Never look for patch/write tools inside IDEA. Local edits via native file tools or `agy-fast` `apply_edits` preserve diff review, `Agy Diff` turn rewind checkpoints, and `agy-idea` `PostToolUse` + `Stop` compile tracking.
   - Only use `idea_rename_symbol` when performing cross-module PSI symbol renames.

2. **Prefer `idea_diagnostics` over slow `mvn compile` / `gradle classes`**
   - After non-trivial Java/Kotlin edits, check compilation and type errors in milliseconds with `idea_diagnostics(files: [...])` instead of spawning a 30–60s Maven/Gradle JVM process.
   - Note: `agy-idea` also runs an automatic `Stop` hook that checks modified JVM files via IDEA's in-memory compiler before finishing a turn.
   - Only call `idea_build_project` when you specifically need **annotation processors or code generators** (Lombok, MapStruct, QueryDSL, Protobuf) to emit generated classes, or for final cross-module verification.

3. **Inspect third-party JARs and JDK classes via `idea_search_symbol` + `idea_read_decompiled`**
   - Never guess library method signatures or Spring/Dubbo/Netty/JDK internals.
   - Step 1: Call `idea_search_symbol(q: "ClassName", include_external: true)` (or batch `queries: ["ClassA", "ClassB"]` in one call) to locate exact `*-sources.jar!/.../*.java|*.kt`, `.jar!/.../*.class`, or `jrt://...` paths.
   - Step 2: Pass those virtual paths to `idea_read_decompiled(file_path: "...")` (or batch `files: [{ file_path, offset, limit }, ...]` in one call) to read attached library sources or Fernflower-decompiled bytecode with exact sequential line slicing.
   - **Scope boundary**: `idea_read_decompiled` only reads files inside the open IDEA project's dependencies and JDK. Use Antigravity's native `read_file` for ordinary local workspace files, and use shell `javap` / `jar` / unzipping `*-sources.jar` for historical or cross-version JARs not in the current project's dependencies.

4. **Use PSI call hierarchy instead of text grep for polymorphic JVM code**
   - Text search misses interface implementations, abstract method overrides, overloaded methods, and Lombok/Kotlin synthesized accessors.
   - Use `idea_call_hierarchy(symbolFqn, analysisKind: "INCOMING_CALLS" | "OUTGOING_CALLS")` (works across both project code and external dependency JARs) and `idea_symbol_info(filePath, line, column)` for exact type and call-graph resolution.

5. **Run single JUnit `@Test` methods directly**
   - Pass the test file path and 1-based line number of the `@Test` method directly to `idea_execute_run(filePath: "...", line: <line>)` (or pass a known `configurationName`) to run a single test method using IDEA's already-resolved classpath and environment.

6. **Pass `projectPath` explicitly in multi-session / multi-project environments & graceful fallback**
   - Always pass explicit `projectPath` when known (especially in Desktop 2.0 Hub without `roots/list`, concurrent sessions, or when multiple projects are open in IDEA).
   - If an `idea_*` error reports workspace ambiguity or inability to auto-determine the project, check `Currently open IDEA project(s)`: if your current workspace IS listed there, simply retry with explicit `projectPath` instead of abandoning the plugin.
   - Only if IntelliJ IDEA MCP Server is unreachable, OR your current workspace is genuinely NOT in `Currently open IDEA project(s)`, fall back seamlessly to native Antigravity tools (`run_command`, `read_file`, `agy-fast`, etc.) and **do not call `idea_*` tools again for the rest of the session** unless the user says they opened IntelliJ IDEA / this project. If the user explicitly asked for IDEA integration, remind them once to enable **Settings | Tools | MCP Server** (and check **Enable Brave Mode**) in IntelliJ IDEA 2026.2+.
