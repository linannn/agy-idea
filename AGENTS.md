# AGENTS.md

`agy-idea` 是 Antigravity 桥接 IntelliJ IDEA `/stream` MCP Server 的插件，附带 `SessionStart` / `PostToolUse` / `Stop` 内存编译红线 Hook。

## 常用命令

- `npm test`：运行 `test/test-suite.mjs` 全部测试（含 Mock `/stream` 服务与协议契约测试）
- `npm run validate`：在临时白名单目录运行 `agy plugin validate --strict .`
- `npm run install-plugin`：按白名单同步插件文件到本机插件目录（若目标软链指向本仓库则自动跳过）

## 关键约束

- **零依赖无构建**：仅使用 Node 内置模块，保持 `package.json` 无第三方依赖；禁止把开发规则放进 `rules/AGENTS.md`（会注入插件用户的全局会话，用户指引留在 `skills/idea-bridge/SKILL.md`）。
- **上游黑名单与非幂等保护**：`src/tool-catalog.mjs` 的 `BLOCKED_UPSTREAM_TOOLS` 绝不暴露（本地文件编辑走 Antigravity 原生工具）；`src/mcp-bridge.mjs` 的 `NON_IDEMPOTENT_UPSTREAM_TOOLS` 在断连或超时后禁止自动重试。
- **回环安全与连接生命周期**：上游地址须经 `src/discovery.mjs` 的 `validateStreamUrl` 校验为 loopback（`agent: false` 绕过代理），放行远端须显式设置 `AGY_IDEA_ALLOW_REMOTE=1`；轮换 `StreamableHttpClient` 用 `retire()` 排空在途请求，`close()` 后禁止重连复活。
- **Hook Fail-open**：`src/hook-runner.mjs` 在 IDEA/工程不可用、无 JVM 文件改动或停止原因非 `NO_TOOL_CALL` 时静默放行，遵守 `AGY_IDEA_STOP_BUDGET_MS` 与 `AGY_IDEA_MAX_CONTINUATIONS`。
- **同步与验证**：版本号须同步 4 处（`package.json`、`plugin.json`、`src/mcp-bridge.mjs` 的 `BRIDGE_VERSION`、`src/stream-client.mjs` 的 `clientVersion`）；新增分发文件同步 `scripts/install-plugin.mjs` 白名单；工具/Hook/行为变更同步 `mcp_config.json`、`hooks.json`、`skills/idea-bridge/SKILL.md` 与中英文 README；改动路由、并发、协议或 Hook 时在 `test/test-suite.mjs` 补回归用例，提交前跑通 `npm test && npm run validate`。
