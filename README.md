# magpie-tools-agy

[![CI](https://github.com/yyscream/magpie-tools-agy/actions/workflows/ci.yml/badge.svg)](https://github.com/yyscream/magpie-tools-agy/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](package.json)

一个**零外部依赖**、**100% 遵守 Google Antigravity 最新服务条款（ToS）**的 [Magpie](https://usemagpie.ai) Tools 插件 + 独立 MCP stdio Server。

本仓库**仅通过调用用户本机官方未修改的 `agy` CLI**（`agy -p` / `--input-format stream-json` / `--output-format stream-json` / 官方只读子命令）将 Antigravity 的子 Agent 与深度推理“大脑”能力暴露给其他 Coding Agent（Claude Code、Codex、Cursor、OpenCode 等）：

- **绝不做模型反代**（不暴露 `/v1/chat/completions`、`/v1/messages` 等 OpenAI/Anthropic 协议代理）
- **绝不读取或窃取 OAuth token / 凭据文件 / Keyring**（完全依赖用户自行完成官方 `agy` 登录）
- **零外部 npm 依赖**（纯 Node.js >= 20 原生 ESM，无需 `npm install` 即可直接运行与测试）

---

## 核心特性与 12 个 MCP 工具

`index.mjs` 严格遵守 Magpie 插件规范，**只导出一个 async 插件函数**（`export const AgyTools`），全部辅助逻辑位于 `lib/`。

| 分类 | 工具名 | 底层官方 `agy` 命令 | 说明 |
| --- | --- | --- | --- |
| 单次/续接执行 | `run` | `agy -p --output-format json` | 支持 `--conversation`、`--continue`、`--model`、`--effort`、`--agent`、`--mode`、`--add-dir`、`--sandbox`、`--json-schema`、`--disable-slash-commands`、`--print-timeout` |
| 单次/续接执行 | `continue` | `agy -p --output-format json (--conversation \| --continue)` | 续接指定 `conversation` 或最近一次会话 |
| 只读规划与审查 | `plan` | `agy -p --mode plan --sandbox --output-format json --json-schema` | **强制只读与沙箱**，禁止跳过权限，返回结构化施工方案（摘要、假设、风险、涉及文件、有序步骤、验证计划、待确认问题） |
| 只读规划与审查 | `review` | `agy -p --mode plan --sandbox --output-format json --json-schema` | **强制只读与沙箱**，禁止跳过权限，返回结构化 **P0 / P1 / P2** 代码审查结果 |
| 常驻热会话 | `session_open` | `agy --input-format stream-json --output-format stream-json` | 启动常驻多轮热会话（可选 `initialPrompt` 预热），含闲置自动释放定时器 |
| 常驻热会话 | `session_send` | stdin NDJSON `{"event":"user",...}` | 向指定热会话发送一轮 prompt，串行等待该轮 `result` 返回 |
| 常驻热会话 | `session_close` | 关闭 stdin 优雅退出 | 释放热会话子进程与定时器 |
| 后台异步长任务 | `job_start` | `agy -p --output-format stream-json` | 非阻塞启动后台长任务，立即返回 `jobId` 与原始 NDJSON 日志文件 |
| 后台异步长任务 | `job_poll` | 实时解析 `init` / `step_update` / `result` | 查询实时步骤进度、工具调用摘要、增量事件（`sinceEvent`）、长轮询（`waitMs`）与最终结果 |
| 后台异步长任务 | `job_cancel` | 中止排队或终止运行中子进程 | 立即取消任务并释放并发槽位 |
| 发现与观测 | `discover` | `agy models` / `agy agents` / `agy conversations list` / `agy -p /usage --output-format json` | 只读查询可用模型、自定义 Agent、历史会话列表与账号额度 |
| 发现与观测 | `status` | `agy --version` + 运行时快照 | 查看本机 `agy` 版本、安全默认策略、并发槽位、热会话与后台任务实时状态 |

---

## 安全与工程保障

- **默认开启 `--sandbox`**：除用户显式传入 `sandbox: false` 且非只读工具外，默认附加 `--sandbox`；`plan` / `review` 强制锁定 `--mode plan --sandbox`。
- **默认禁用 `--dangerously-skip-permissions`**：调用方传入 `dangerouslySkipPermissions: true` 默认直接拒绝；仅当管理员在插件 `options`（`allowDangerousSkipPermissions: true`）或环境变量（`MAGPIE_AGY_ALLOW_DANGEROUS_SKIP_PERMISSIONS=true`）中显式授权后，才允许在非只读工具中使用。`plan` / `review` 无论配置如何均绝对禁止。
- **并发限流**：默认 `maxConcurrentRuns = 2`，超出上限的调用自动排队并支持 `AbortSignal` 取消。
- **大输出截断与落盘**：当响应或 `stderr` 超过 `maxOutputChars`（默认 `32000` 字符）时，保留头尾摘要并自动将完整内容写入 `logDir`（0600 权限）返回 `logFile` 路径，同时确保绝不触发 Magpie 32 MiB 单行传输限制。
- **防命令注入**：所有子进程参数一律通过数组传给 `child_process.spawn(..., { shell: false })`。

---

## 快速开始

### 前置条件

1. 已安装 Node.js `>= 20.0.0`
2. 本机已安装官方 [Antigravity CLI (`agy`)](https://antigravity.google/docs/cli/reference) 并完成交互式登录：
   ```bash
   agy --version
   agy models
   ```

### 方式一：作为 Magpie Tools 插件使用

在 Magpie 中从本地目录或 GitHub / npm 安装插件：

```bash
# 本地目录试用
magpie plugin add ./magpie-tools-agy
magpie plugin
```

安装后，Magpie 会自动通过内置 MCP 端点（`/mcp/magpie/tools`）将全部 12 个工具暴露给所有已连接的 Coding Agent。

可选在 Magpie 中配置插件 options：

```bash
magpie plugin options magpie-tools-agy '{"defaultSandbox":true,"maxConcurrentRuns":2,"defaultModel":"gemini-4-neon-high"}'
```

### 方式二：作为独立 MCP stdio Server 使用

无需 Magpie，任何支持 MCP stdio 的客户端（Claude Code、Codex、Cursor、Windsurf、Cline 等）都可以直接挂载 `bin/mcp-stdio.mjs`：

```json
{
  "mcpServers": {
    "agy-brain": {
      "command": "node",
      "args": [
        "/path/to/magpie-tools-agy/bin/mcp-stdio.mjs",
        "--prefix",
        "agy_"
      ]
    }
  }
}
```

命令行选项可通过 `node bin/mcp-stdio.mjs --help` 查看，同时支持通过环境变量配置：

| 配置项（Magpie `options`） | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `agyBin` | `MAGPIE_AGY_BIN` | `agy` | 官方 `agy` 可执行文件路径 |
| `defaultCwd` | `MAGPIE_AGY_CWD` | 当前工作目录 | 默认工作目录 |
| `defaultModel` | `MAGPIE_AGY_MODEL` | `""` | 默认模型 slug |
| `defaultEffort` | `MAGPIE_AGY_EFFORT` | `""` | 默认推理深度（`low`..`max`） |
| `defaultAgent` | `MAGPIE_AGY_AGENT` | `""` | 默认自定义 Agent |
| `defaultSandbox` | `MAGPIE_AGY_SANDBOX` | `true` | 默认是否开启 `--sandbox` |
| `allowDangerousSkipPermissions` | `MAGPIE_AGY_ALLOW_DANGEROUS_SKIP_PERMISSIONS` | `false` | 是否允许显式启用 `--dangerously-skip-permissions` |
| `maxConcurrentRuns` | `MAGPIE_AGY_MAX_CONCURRENT_RUNS` | `2` | 最大并发 `agy` 运行数 |
| `maxSessions` | `MAGPIE_AGY_MAX_SESSIONS` | `3` | 最大活跃热会话数 |
| `sessionIdleTimeoutMs` | `MAGPIE_AGY_SESSION_IDLE_TIMEOUT_MS` | `600000` | 热会话闲置自动释放时长（毫秒） |
| `maxJobs` | `MAGPIE_AGY_MAX_JOBS` | `8` | 最大并发/活跃后台任务数 |
| `maxOutputChars` | `MAGPIE_AGY_MAX_OUTPUT_CHARS` | `32000` | 内联响应截断阈值（超限落盘） |
| `defaultPrintTimeout` | `MAGPIE_AGY_PRINT_TIMEOUT` | `10m` | 默认 `--print-timeout` |
| `logDir` | `MAGPIE_AGY_LOG_DIR` | `<tmpdir>/magpie-tools-agy-logs` | 截断日志与任务事件流目录 |
| `toolPrefix` | `MAGPIE_AGY_TOOL_PREFIX` | `""` | 独立 MCP stdio 模式可选工具名前缀 |

---

## 自动呼叫大脑规则模板

仓库内置了 [`rules/auto-brain-routing.md`](rules/auto-brain-routing.md)，可直接复制到你的 `CLAUDE.md`、`AGENTS.md`、`.cursor/rules/` 或 Magpie Library Rules 中，指导外层主力 Agent 在复杂规划、PR 审查、多轮讨论和长任务场景下自动路由到对应的 `agy` 工具。

---

## 项目结构

```text
magpie-tools-agy/
├── index.mjs                    # Magpie 插件入口（仅导出单个 async 函数 AgyTools）
├── bin/
│   └── mcp-stdio.mjs            # 独立零依赖 MCP stdio Server CLI 入口
├── lib/
│   ├── agy-runner.mjs           # 官方 agy 子进程调用与只读命令解析器
│   ├── config.mjs               # 配置合并与安全默认值
│   ├── job-manager.mjs          # stream-json 后台异步长任务管理器
│   ├── limiter.mjs              # 并发控制信号量（maxConcurrentRuns）
│   ├── mcp-stdio.mjs            # 零依赖 JSON-RPC 2.0 MCP stdio 实现
│   ├── output.mjs               # 大输出截断与日志文件落盘
│   ├── plugin.mjs               # 运行时组装与进程退出清理
│   ├── schemas.mjs              # plan / review 内置结构化 JSON Schema
│   ├── session-manager.mjs      # stream-json 常驻热会话管理器（含闲置自动释放）
│   ├── tools.mjs                # 12 个 MCP 工具定义与参数校验
│   └── validation.mjs           # 参数安全校验与官方 CLI flag 构建器
├── rules/
│   └── auto-brain-routing.md    # 自动呼叫大脑规则模板
├── test/                        # 完整 mock 测试套件（Node 内置 test runner）
└── .github/workflows/ci.yml     # 跨平台（Linux/macOS/Windows）CI
```

---

## 运行测试

```bash
npm test
```

所有测试基于 Node.js 内置 `node:test` 与高保真 `test/mock-agy.mjs`，无需任何外部依赖，也不消耗真实 Antigravity 额度。

---

## License

[MIT](LICENSE)
