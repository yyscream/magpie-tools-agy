# Auto Brain Routing Rule — `magpie-tools-agy`

> 将本规则片段加入到你的外层 Coding Agent 全局或项目级指令中（如 `CLAUDE.md`、`AGENTS.md`、`.cursor/rules/`、DSH 指令或 Magpie Library Rules），让主力编码 Agent 在重要方案复核、复杂代码审查、第二模型意见和持续 `agy` 会话中，以**可追溯、上下文完备、结果可核验、不串会话**的方式调用本地官方 Antigravity CLI（`agy`）。

---

## 1. 定位与合规边界

- 本组工具仅调用本机官方未修改的 `agy` CLI，绝不做模型反代，不读取 OAuth token。
- 安全基线不变：默认开启 `--sandbox`、默认禁用 `--dangerously-skip-permissions`、`plan` / `review` 强制 `--mode plan --sandbox` 只读。
- **每次调用必须核对返回的实际调用信息**：`requestedModel`、`resolvedModel`、`resolvedEffort`、`conversationId`、`executionSeconds` / `wallDurationMs`、`usage`。即使未显式指定模型，也应按 `resolvedModel` 与 `resolvedEffort` 记录真实归因。
- **结构化结果唯一入口**：`plan` 与 `review` 的完整结果统一在 `structuredOutput` 中；`review` 同时需检查 `localVerification.status`（`passed` / `partial` / `failed`）与 `countsVerified` / `pathsVerified`。

## 2. 标准化上下文交接（调用 `plan` / `review` 必做）

`agy` **看不到**外层 Agent（如 DSH / Claude Code / Codex）的当前对话历史。调用 `plan` 或 `review` 时，禁止只丢一句模糊任务，**必须按以下 6 项固定槽位交接完整上下文**：

1. **目标与背景**（`task` / `goal` + `background`）
2. **工作目录 `cwd`**（显式传绝对路径，跨目录时附带 `addDirs`）
3. **相关文件或 diff**（`files` 路径列表和/或统一 `diff`）
4. **已知结论**（`knownConclusions`：已验证的事实、已定位的根因或已通过的测试）
5. **约束与验收标准**（`constraints` + `acceptanceCriteria`）
6. **希望重点检查的内容**（`focus`：如并发、安全、兼容性、资源释放）

## 3. 何时自动呼叫大脑（触发策略）

### 场景 A：重要方案复核与复杂变更前 → 优先后台 `job_start`，短任务走 `plan`
- 同步 `plan` / `review` 默认受 `syncBudgetMs = 45000ms` 预算约束（留出外层约 55s MCP 超时余量）：
  - **复杂代码库、长 diff 或高 effort（`high` / `xhigh`）** 耗时常接近 30–40 秒，**默认推荐改用后台 `job_start`（配合 `mode: "plan"`, `sandbox: true`, `jsonSchema`, `printTimeout: "120s"`）** + `job_poll` 获取结构化计划或审查结果；
  - 仅在上下文精简、期望 `< 35s` 完成的短任务时直接调用同步 `plan` / `review`。
- 满足以下任意条件时，**先做只读规划**：
  - 预计改动 **≥ 3 个文件**，或跨越模块/协议/状态机边界；
  - 涉及并发控制、安全边界、认证授权、数据迁移或公共 API 变更；
  - 方案存在架构权衡或根因尚未完全确认。
- 若遇到 `COMMAND_PERMISSION_AUTO_DENIED`（`retryable: false`），禁止重复盲试：直接将关键代码片段 / diff 内联到 prompt 中重跑，或仅在确需假设草稿时传 `allowDegradedOnPermissionDenied: true`（结果明确带 `degraded: true`）。

### 场景 B：关键实现完成后独立审查（第二意见）→ 调用 `review`
在完成核心改动、并发/安全逻辑或提交 PR 前，**自动调用 `review`** 获取结构化 P0 / P1 / P2 发现（每项均含：严重级别、文件及行号、问题机制与触发条件、证据与影响、置信度、修复建议、验证方式）。

**第二意见核验硬规（严禁照单全收）：**
- `review` 的输出只是独立“第二意见”，**调用方必须逐条回到真实代码与测试中独立核验**后再决定是否修改；
- 对 `confidence: "low"` 或 `"medium"` 的条目，必须先按 `verification` 字段验证是否真实存在再动手；
- 核验确认为真实问题后：`P0` 必须全部修复并复测，`P1` 优先修复（暂不修须向用户说明风险），`P2` 择优采纳。

### 场景 C：多轮连续深度讨论 → `session_open` → `session_send` → `session_close`
- 需要与 `agy` 连续交互 **≥ 2 轮** 时，使用 `session_open` 打开常驻热会话，并附带清晰的 `label` / `correlationId`；
- **用完必须立即调用 `session_close(sessionId)` 主动释放**，不要等闲置超时，避免串会话与进程资源占用；
- 不要向 `session_send` 发送 `/model` 或 `/usage` 等 CLI 内置命令，查询模型/额度请用 `discover` 或 `status`。

### 场景 D：耗时 > 60s 的长链路任务 → `job_start` → `job_poll` → `job_cancel`
- 使用 `job_start` 异步启动，并附带 `label` / `correlationId`；
- 轮询时始终传入显式 `jobId`（配合 `waitMs: 5000` 和 `sinceEvent` 增量拉取）；
- 方向偏离或不再需要结果时，立刻调用 `job_cancel(jobId)` 回收并发槽位。

## 4. 并行场景会话与任务隔离规范（防错配硬规）

1. **显式绑定 ID**：并行场景下必须始终显式传递 `conversationId`、`sessionId` 和 `jobId`（配合 `label` / `correlationId` 区分不同子任务）。
2. **禁止依赖 `continueLast`**：多任务并行时严禁使用 `continueLast: true` 或省略 `continue` 的 `conversationId`（插件在检测到并发活动时也会主动拦截），防止续接到非预期会话。
3. **热会话用完即关**：每个 `session_open` 必须配对 `session_close`，严禁跨无关任务复用同一个热会话。
4. **先探活再调度**：不确定默认模型、可用模型或并发占用时，先调用 `status` 或 `discover`。
5. **大输出按需查阅**：若结果含 `outputTruncated: true` 与 `logFile`，先读摘要，按需再查阅 `logFile`。

## 5. 可选：主控模式（默认关闭）

- 本规则第 1~4 节适用于日常全部单次/热会话/后台任务调用，默认不启用主控编排。
- 仅当用户**明确要求“agy 主控”**时，才按 [rules/orchestration-protocol.md](orchestration-protocol.md) 使用独立的 `orch_start` / `orch_report` / `orch_status` / `orch_control` / `orch_events` 编排工具。
