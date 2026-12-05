# Auto Brain Routing Rule — `magpie-tools-agy`

> 将本规则片段加入到你的外层 Coding Agent 全局或项目级指令中（如 `CLAUDE.md`、`AGENTS.md`、`.cursor/rules/` 或 Magpie Library Rules），让主力编码 Agent 在需要深度规划、只读审查或高难度架构推演时，自动呼叫本地官方 Antigravity CLI（`agy`）作为“第二大脑”。

---

## 1. 定位与合规边界

- 本组工具（在 Magpie 下名称通常为 `magpie-tools-agy_<tool>`；独立 MCP stdio 下为 `<tool>` 或 `<prefix><tool>`）仅调用本机官方未修改的 `agy` CLI。
- 默认开启 `--sandbox`、默认禁用 `--dangerously-skip-permissions`、并发上限 `2`。
- `plan` 与 `review` 强制运行在 `--mode plan --sandbox` 只读模式，绝对不会修改工作区文件。

## 2. 何时自动呼叫大脑（触发策略）

### 场景 A：复杂变更前先出结构化施工方案 → 调用 `plan`
满足以下任意条件时，**先调用 `plan`** 获取结构化施工方案，再开始动手修改代码：
- 预计改动 **≥ 3 个文件**，或跨越前后端/协议/状态机边界；
- 涉及并发控制、安全边界、认证授权、数据迁移或公共 API 变更；
- 用户需求存在多种架构权衡，或问题根因尚未明确。

调用建议：
- 传入清晰的 `task`、`files`（关键入口文件）和 `constraints`；
- 拿到 `plan` 返回的 `steps`、`risks`、`filesToTouch`、`verificationPlan` 后，由当前主力 Agent 落地实现。

### 场景 B：关键实现完成后独立审查 → 调用 `review`
在以下节点，**自动调用 `review`** 获取 P0 / P1 / P2 结构化审查意见：
- 完成核心业务逻辑、并发代码、安全校验或 PR 级 diff 后；
- 准备提交代码 / 合并分支前；
- 测试虽通过但改动涉及边界条件、错误处理或资源泄漏风险。

处置规则：
- 若 `review.counts.p0 > 0`：**必须全部修复**并重新验证后再交付；
- 若 `review.counts.p1 > 0`：优先修复，若暂不修复需向用户明确说明原因与风险；
- 若仅有 `P2`：按改动范围择优采纳。

### 场景 C：多轮连续架构讨论 / 深度排错 → 使用热会话 `session_open` → `session_send` → `session_close`
- 当需要与 `agy` 连续交互 **≥ 2 轮**（例如逐步追问根因、迭代设计方案）时，优先用 `session_open` 打开常驻 `stream-json` 热会话，避免反复冷启动；
- 讨论结束后务必调用 `session_close` 主动释放子进程（即便忘记，也会在闲置超时后自动释放）；
- 注意：不要向 `session_send` 发送 `/model` 或 `/usage` 等 CLI 内置斜杠命令；查询模型或额度请使用 `discover`。

### 场景 D：耗时较长的调研、大规模代码审计或长链路任务 → 使用后台异步任务 `job_start` → `job_poll` → `job_cancel`
- 预计执行时间超过 **60 秒** 的复杂任务，优先使用 `job_start` 异步启动；
- 使用 `job_poll`（建议传入 `waitMs: 5000` 和上次返回的 `progress.latestEventSeq` 作为 `sinceEvent`）增量跟踪实时步骤进度；
- 如发现方向偏离或不再需要结果，立即调用 `job_cancel` 回收并发槽位。

### 场景 E：单次受控委派或续接历史会话 → `run` / `continue`
- 明确的单次问答、小范围只读分析或结构化抽取（可配 `jsonSchema`），使用 `run`；
- 需要继续上次 `run` / `plan` / `review` 返回的 `conversationId` 时，使用 `continue`。

### 场景 F：调用前探测可用模型、额度与运行状态 → `discover` / `status`
- 不确定当前账号支持哪些模型 slug、自定义 agent 或剩余额度时，先调用 `discover`（`target: "models" | "agents" | "conversations" | "usage" | "all"`）；
- 怀疑并发槽位已满或热会话未释放时，调用 `status` 检查实时状态。

## 3. 安全与防滥用守则

1. **只读优先**：能用 `plan` / `review` 解决的绝不用可写模式 `run`。
2. **保持沙箱**：不要主动传 `sandbox: false`，除非任务明确要求且用户已授权。
3. **不要请求跳过权限**：默认禁止 `dangerouslySkipPermissions: true`，不要尝试绕过安全策略。
4. **避免重复并发**：并发上限默认为 `2`，勿在同一回合内盲目并行触发大量 `agy` 调用。
5. **大输出按需查阅**：若返回结果包含 `outputTruncated: true` 与 `logFile`，先读截断摘要，仅在必要时按行查阅 `logFile`。
