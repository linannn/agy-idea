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

- **动态端口发现 + 多工程自动路由 + 离线静默休眠**：自动解析 JetBrains `options/mcpServer.xml` 并在 `<300ms` 内并发探测活跃 `/stream` 端口；自动注入 `projectPath`、自愈匹配多窗口 `OpenProjects`；内置 `disabled_plugins.txt` 禁用诊断；未开 IDEA 时静默休眠绝不报错。
- **实测节省 92.7% Schema Token + 路径双向兼容**：将 56 个原始工具（~31.2K Token）精炼为 **12 个语义级 PSI 工具（~2.2K Token）**，**自动将模型习惯传入的工作区绝对路径转换为 IDEA 要求的工程相对路径**，永久拉黑冲突写文件/终端工具。
- **独立语义的二方包/JDK 反编译（`idea_read_decompiled`）**：配合 `idea_search_symbol(include_external: true)` 一键直读 Maven/Gradle 依赖包 `.jar!/xxx.class` 与 JDK `jrt://` / `src.zip!/` 源码，告别盲猜底层实现。
- **330ms 无感编译红线守门员（`PostToolUse` + `Stop` Hooks）**：本轮修改过 `.java` / `.kt` / `.kts` / `.scala` / `.groovy` 准备收工时，若该工程已在 IDEA 打开，后台仅花 **~330ms** 调 IDEA 内存编译器查错（省掉 40 秒 `mvn compile`），发现红线自动打回给 Agent 当场修干净再交卷。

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

### 日常默认开启的核心工具（12 个）

| 暴露工具名 | 映射 IDEA 底层工具 | 核心用途 |
| --- | --- | --- |
| `idea_diagnostics` | `lint_files` | 毫秒级复用 IDEA 内存 PSI 编译器查错，替代缓慢的 `mvn compile` |
| `idea_read_decompiled` | `read_file` | 专用于读取 `jar://`、`jrt://`、`src.zip!/`、`.jar!/pkg/Foo.class` 二方包与 JDK 反编译源码 |
| `idea_symbol_info` | `get_symbol_info` | 查询指定 1-based 行列符号的精确泛型推导、重载签名与 Javadoc/KDoc |
| `idea_search_symbol` | `search_symbol` | IDEA 符号索引检索（传 `include_external: true` 可定位依赖包与 JDK 类路径） |
| `idea_call_hierarchy` | `analyze_calls` | 真实 PSI 调用树分析，精准穿透接口实现类、多态重写与构造器调用 |
| `idea_rename_symbol` | `rename_refactoring` | 跨模块安全的 PSI 级重命名重构（自动同步所有调用点、重写与 `import`） |
| `idea_reformat` | `reformat_file` | 按工程 `.editorconfig` / IDEA Code Style 格式化指定文件 |
| `idea_run_configurations` | `get_run_configurations` | 列出工程运行配置，或传 `filePath` 发现单文件内可运行的 `@Test` / `main` 行号 |
| `idea_execute_run` | `execute_run_configuration` | 按配置名运行，或传 `filePath + line` 单跑某一个 JUnit `@Test` 方法并拿回控制台输出 |
| `idea_build_project` | `build_project` | 仅在需要触发 Lombok / MapStruct / QueryDSL 等编译期代码生成或跨模块增量编译时调用 |
| `idea_open_editors` | `get_all_open_file_paths` + `open_file_in_editor` | 获取当前 IDEA 正在查看的激活文件与打开的 Tab（或将指定文件在 IDEA 中打开聚焦） |
| `idea_project_structure` | `get_project_modules` + `get_project_dependencies` | 查询多模块拓扑结构及 Maven/Gradle 解析后的依赖列表 |

### 按需开启的 Debug 调试工具组（6 个）

为保持日常上下文极简，断点调试工具组（`idea_debug_start`、`idea_debug_breakpoint`、`idea_debug_control`、`idea_debug_stack`、`idea_debug_eval`、`idea_debug_status`，对接 IDEA `xdebug_*` 工具集）默认关闭，可通过 `AGY_IDEA_DEBUGGER=1` 或 `$PLUGIN_DATA/config.json` 配置 `{"debugger": true}` 开启。

### 永久拦截的黑名单工具

`apply_patch`、`create_new_file`、`execute_terminal_command`、`list_directory_tree`、`search_text`、`search_regex`、`search_file`、`git_status`、`get_repositories`、`simulate_progress`、`execute_tool` 均在网关层永久拦截，确保所有本地源码修改始终走 Antigravity 原生编辑与 [`Agy Diff`](https://github.com/linannn/agy-diff) 追踪链路。

---

## 可选配置项

支持通过环境变量或 `$PLUGIN_DATA/config.json` 控制：

| 变量名 / 配置键 | 默认值 | 说明 |
| --- | --- | --- |
| `AGY_IDEA_MCP_URL` | *（自动探测）* | 手动指定 IDEA `/stream` 地址（如 `http://127.0.0.1:64342/stream`） |
| `AGY_IDEA_PORTS` | `64342,64362,...` | 自定义并发探测的候选端口列表 |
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
npm test              # 运行 9 组全隔离测试套件 + IDEA 2026.2.1 真机 Schema 契约校验
npm run validate      # 执行 `agy plugin validate --strict .`
npm run install-plugin
```

## 开源协议

[MIT](./LICENSE)
