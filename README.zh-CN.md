<div align="center">

<img src="./assets/logo.svg" width="72" height="72" alt="Agy IDEA Logo" />

# Agy IDEA

**面向 Google Antigravity 的零点击 IntelliJ IDEA 智能 MCP 桥接网关、Fernflower 二方包反编译与毫秒级编译红线守门员**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey.svg)](#首次启用设置)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-MCP%20%2B%20Hooks%20Plugin-fe315d.svg)](https://antigravity.google/docs/plugins)

[English](./README.md) | 简体中文

</div>

---

## 为什么需要 Agy IDEA？

IntelliJ IDEA 2026.2+ 原生内置了 MCP Server（IDEA Ultimate 实测暴露多达 **56 个底层工具、约 31.2K Schema Token**），但官方内置客户端自动配置器唯独漏掉了 **Google Antigravity**；且如果让 Agent 裸连官方 `/stream` 端点，会遇到五大实战痛点：

1. **端口漂移与离线报错**：IDEA 动态分配 `64342`、`64362` 等端口，写死地址后只要未启动 IDEA 或多开 IDE 就会报错。
2. **多窗口工程冲突**：同时打开两个以上 IDEA 窗口时，工具调用直接报 `No exact project is specified while multiple projects are opened`。
3. **31K Token 膨胀与提示词劫持**：官方 56 个工具原始 JSON Schema 高达 **124 KB（~31,200 Token）**，且夹带强烈误导指令（如 *"You MUST prefer this tool over ls"*、*"You have to use build_project after edits"*）。
4. **破坏原生编辑流与 [`Agy Diff`](https://github.com/linannn/agy-diff)**：裸露 IDEA 的 `apply_patch`、`create_new_file`、`execute_terminal_command` 会绕过 Antigravity 原生编辑权限确认，并破坏姊妹插件 `Agy Diff` 的时光机回滚快照。
5. **反编译神器被埋没**：IDEA 强大的 Fernflower 字节码反编译能力藏在与原生重名的 `read_file` 中，导致模型既容易撞车，又不知道能直读 `.jar!/` 二方/三方包与 JDK `jrt://` 源码。

**Agy IDEA** 以 **零外部运行时依赖的纯后台 Node.js (>=20) 插件** 一次性解决以上全部问题：

- **动态端口发现 + 多会话安全路由 + 离线静默休眠**：自动解析 JetBrains `options/mcpServer.xml` 并在 `<300ms` 内并发探测活跃 `/stream` 端口；按会话隔离记录 JVM 工作区提示（避免并发非 JVM 仓库污染与多工程静默串库）；自动注入 `projectPath`、自愈匹配多窗口 `OpenProjects`；内置 `disabled_plugins.txt` 禁用诊断；未开 IDEA 时静默休眠绝不报错。
- **实测节省 93%+ Schema Token + 批量执行 + 路径双向兼容**：将 56 个原始工具（~31.2K Token）精炼为 **8 个语义级 PSI 工具（总计 ~2.0K Token；其中 4 个高频工具常驻 Eager 约 ~1.0K Token，其余 4 个默认 Lazy 懒加载）**，支持单次调用并发批量查符号（`queries`）与读依赖（`files`）以压缩串行审核耗时，**自动将模型习惯传入的工作区绝对路径转换为 IDEA 要求的工程相对路径**，永久拉黑冲突写文件/终端工具。
- **独立语义的二方包源码/反编译读取（`idea_read_decompiled`）**：配合 `idea_search_symbol(include_external: true)` 一键直读 Maven/Gradle 依赖包 `*-sources.jar!/.../*.java|*.kt`、`.jar!/xxx.class` 反编译与 JDK `jrt://` / `src.zip!/` 源码，并在网关层修复 IDEA 原生头尾截断，提供精确顺序 `offset`/`limit` 分页。
- **330ms 无感编译红线守门员（`PostToolUse` + `Stop` Hooks）**：自动追踪原生编辑、`agy-fast` `apply_edits` 及 `idea_rename_symbol` 目标文件（含同名类重命名）涉及的 `.java` / `.kt` / `.kts` / `.scala` / `.groovy` 文件，准备收工时若该工程已在 IDEA 打开，后台仅花 **~330ms** 调 IDEA 内存编译器查错（省掉 40 秒 `mvn compile`），发现红线自动打回给 Agent 当场修干净再交卷（跨模块调用方验证可按需调用 `idea_build_project`）。

---

## 安装方式

### 方式一：通过 GitHub 一键安装（推荐）

零外部依赖、无需任何构建步骤：

```bash
agy plugin install https://github.com/linannn/agy-idea
```

### 方式二：本地克隆安装 / 源码开发

```bash
git clone https://github.com/linannn/agy-idea.git
cd agy-idea
agy plugin install .
```

或同步安装至 `~/.gemini/config/plugins/agy-idea`：

```bash
npm test
npm run install-plugin
```

---

## 首次启用设置

打开 IntelliJ IDEA (2026.2+) → **Settings | Tools | MCP Server**：

1. 勾选 **Enable MCP Server** *（若找不到该菜单，请先在 **Settings | Plugins | Installed** 中确保内置 **MCP Server** 插件处于启用状态）*
2. *（推荐）* 顺手勾选 **Enable Brave Mode**，避免通过 `idea_execute_run` 跑单测时 IDEA 前台弹出确认框。

开启后无需重启 Antigravity，哪怕在对话中途才打开 IDEA 也能即插即用。

---

## 精选暴露的 MCP 工具

### 日常默认开启的核心工具（8 个：4 Eager + 4 Lazy）

| 暴露工具名 | 加载方式 | 映射 IDEA 底层工具 | 核心用途 |
| --- | --- | --- | --- |
| `idea_diagnostics` | Eager | `lint_files` | 毫秒级复用 IDEA 内存 PSI 编译器查错，替代缓慢的 `mvn compile` |
| `idea_read_decompiled` | Eager | `read_file` | 读取 `*-sources.jar!/.../*.java|*.kt`、`jar://`、`jrt://`、`.jar!/pkg/Foo.class` 依赖源码与反编译，支持精确顺序分页和 `files` 批量读 |
| `idea_search_symbol` | Eager | `search_symbol` | IDEA 符号索引检索（支持 `queries` 批量查；`include_external: true` 定位依赖包与 JDK 路径） |
| `idea_call_hierarchy` | Eager | `analyze_calls` | 真实 PSI 调用树分析，精准穿透接口实现类、多态重写、构造器与外部依赖 JAR |
| `idea_symbol_info` | Lazy | `get_symbol_info` | 查询指定 1-based 行列符号的精确泛型推导、重载签名与 Javadoc/KDoc |
| `idea_rename_symbol` | Lazy | `rename_refactoring` | 跨模块安全的 PSI 级重命名重构（自动同步所有调用点、重写与 `import`） |
| `idea_execute_run` | Lazy | `execute_run_configuration` | 按配置名运行，或传 `filePath + line` 单跑某一个 JUnit `@Test` 方法并拿回控制台输出 |
| `idea_build_project` | Lazy | `build_project` | 仅在需要触发 Lombok / MapStruct / QueryDSL 等编译期代码生成或跨模块增量编译时调用 |

### 按需开启的 Debug 调试工具组（6 个）

为保持日常上下文极简，断点调试工具组（`idea_debug_start`、`idea_debug_breakpoint`、`idea_debug_control`、`idea_debug_stack`、`idea_debug_eval`、`idea_debug_status`，对接 IDEA `xdebug_*` 工具集）默认关闭，可通过 `AGY_IDEA_DEBUGGER=1` 或 `$PLUGIN_DATA/config.json` 配置 `{"debugger": true}` 开启。

### 永久拦截的黑名单工具

`apply_patch`、`create_new_file`、`execute_terminal_command`、`list_directory_tree`、`search_text`、`search_regex`、`search_file`、`git_status`、`get_repositories`、`simulate_progress`、`execute_tool` 均在网关层永久拦截，确保所有本地源码修改始终走 Antigravity 原生编辑与 [`Agy Diff`](https://github.com/linannn/agy-diff) 追踪链路。

---

## 可选配置项

支持通过环境变量或 `$PLUGIN_DATA/config.json` 控制：

| 变量名 / 配置键 | 默认值 | 说明 |
| --- | --- | --- |
| `AGY_IDEA_MCP_URL` | *（自动探测）* | 手动指定本机回环 IDEA `/stream` 地址（如 `http://127.0.0.1:64342/stream`；连接非回环地址需显式设置 `AGY_IDEA_ALLOW_REMOTE=1`） |
| `AGY_IDEA_PORTS` | `64342,64362,...` | 自定义并发探测的候选端口列表 |
| `AGY_IDEA_PROBE_TIMEOUT_MS` | `1000` | 交互式端口探测超时毫秒数 |
| `AGY_IDEA_DEBUGGER` / `debugger` | `off` | 设为 `1` 或 `true` 开启 6 个 JVM 断点调试工具 |
| `AGY_IDEA_STOP_GUARD` / `stopGuard` | `true` | 设为 `0` 或 `false` 关闭 `Stop` 自动编译红线守门员 |
| `AGY_IDEA_MAX_CONTINUATIONS` | `2` | 单轮用户对话最多允许自动打回修复的次数上限 |

---

## 安全与可靠性

- **100% 本地回环通信**：使用 Node 内置 `node:http`（`agent: false`）直连 `127.0.0.1`，绕过系统代理软件干扰，无任何外部网络请求。
- **非幂等操作防误重放**：只读 PSI 分析在 IDEA 重启或会话过期（HTTP 404）时无感重握手恢复；执行类工具（`idea_execute_run`、`idea_build_project`、`idea_rename_symbol`）中途断连绝不盲目重放，防止重复拉起进程。
- **防死循环编译守门员**：仅拦截 `NO_TOOL_CALL` 正常收工，无改动或未开 IDEA 时 `<5ms` 放行；`PostToolUse` 采用 `O_APPEND` JSONL 并发安全追加，单轮连续自动打回严格封顶 2 次。

---

## 开发与验证

```bash
npm test              # 运行 17 组全隔离测试套件 + IDEA 2026.2.1 真机 Schema 契约校验
npm run validate      # 在临时白名单目录执行 `agy plugin validate --strict .`
npm run install-plugin
```

## 开源协议

[MIT](./LICENSE)
