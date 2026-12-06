# Orchestration Protocol Rule — `magpie-tools-agy` (v4)

> 仅当用户**明确要求进入“agy 主控模式”**时启用本协议。普通单次 `run` / `plan` / `review` / `session_*` / `job_*` 调用绝不自动升级为主控模式。

---

## 1. 启用条件与角色分工

- **默认关闭**：只有用户显式选择让 `agy` 担任任务主控时，才调用 `orch_start`。
- **`agy`（主控者）**：运行在强制 `--mode plan --sandbox` 只读会话中，负责拆分阶段、派发单阶段指令、根据证据调整计划与判断阶段验收；**无本地写权限、不能提权、不能伪造测试或独立审查**。
- **DSH 主智能体（执行负责人）**：负责本地校验指令是否符合契约、在单阶段内自主完成读/搜/改/测（必要时调度只读研究或测试子智能体）、拦截越界或错误指令，并回传结构化执行报告。
- **独立审查者**：当发生实际工作区修改且 `requireIndependentReview: true`（默认开启）时，必须通过全新的 `review` 会话复核（严禁复用主控的 `conversationId`），并经本地核验后通过 `orch_report(independentReview=...)` 提交。

---

## 2. 标准闭环流程（`orch_start` → `orch_report` → `orch_control`）

1. **启动契约（`orch_start`）**：
   - 固定写入目标 `goal`、工作目录 `cwd`、`allowedPaths`、`writableScope`（无写需求保持 `readOnly: true`）、`forbiddenActions`、`acceptanceCriteria` 与预算（默认 `maxPhases=6`、`maxTaskRetries=2`、`maxNoProgressRounds=2`）。
2. **校验与执行阶段（DSH 本地闭环）**：
   - 检查 `currentDirective` 的 `scope`、`permissions`、`instruction` 与本地代码事实是否一致；
   - 若指令与代码事实冲突或技术上错误：不要盲目执行，立即调用 `orch_report(..., status="rejected", summary=..., evidence=[...])`；
   - 若编排器判定越界或主控输出 `needsApproval`（`state="awaiting_approval"`）：必须征得用户明确同意后再调用 `orch_control(action="approve")`，否则调用 `orch_control(action="reject_approval")`。
3. **幂等回传报告与错误码（`orch_report`，v0.9.0 – v0.10.0 强化）**：
   - 始终显式携带 `orchestrationId`、`taskId`、`revision`、`status`（`done | partial | blocked | rejected`）、`summary`、`evidence`、`artifacts`、`verification`、`modifiedFiles`、`scopeObserved`、`stepsExecuted`；
   - 同 `orchestrationId` 下同一 `taskId + revision` 按规范化负载 SHA-256 严格判重：完全相同负载零开销重放并返回**当前最新实时状态**（`idempotentReplay: true`，同时在 `originalOutcome` 保留首次记录快照）；同键不同负载抛出 `ORCHESTRATION_IDEMPOTENCY_CONFLICT`；非当前指令抛出 `ORCHESTRATION_STALE_DIRECTIVE`；终态后新增报告抛出 `ORCHESTRATION_TERMINAL_STATE`；
   - 单次 `partial` 且 `stepsExecuted=0` 且无新证据仅计入 `noProgressStreak` 而不虚增 `taskRetries`。
4. **独立验收、终态审计与收尾**：
   - 当 `state === "awaiting_independent_review"` 时，使用普通 `review` 工具发起**独立新会话**审查 `recordedMutations` / diff，经本地逐条核验后再提交 `orch_report(independentReview={ ..., verifiedByExecutor: true })`；
   - 正常完成、阻断与取消路径会按序记录 `orchestration_completed` / `orchestration_blocked` / `orchestration_canceled` → `orchestrator_session_closed` 审计事件；`reject_approval` 退回主控前会明确记录 `synthetic_report_dispatched`；需要查看单阶段明细证据时调用 `orch_events({ orchestrationId, includeEvidence: true })`。

---

## 3. 安全、崩溃恢复与控制命令（`orch_control`）

- **暂停 / 恢复**：`orch_control(action="pause" | "resume")`；预算/熔断暂停会返回完整 `pauseReasons[]`，恢复时需传入对应扩容参数（`extraPhases`、`extraTaskRetries`、`extraExecutorSteps`、`extraTokens`、`extraDurationMs`、`resetNoProgress=true`），未解除限制时拒绝打开会话并抛出 `ORCHESTRATION_BUDGET_STILL_EXHAUSTED`，解除后自动向主控续发待处理报告并派发下一阶段指令。
- **取消 / 接管**：`orch_control(action="cancel" | "takeover")` 会立刻停止派发并释放主控 warm session，但**不自动回滚已发生的修改**，必须如实核对返回的 `recordedMutations`；终态重复调用返回 `idempotentNoop: true`。
- **中断重启恢复**：若进程重启时仍有 `in_flight` 任务，状态自动变为 `needs_reconciliation`。**严禁直接重放原任务**，必须先检查工作区与磁盘状态，再调用 `orch_control(action="reconcile", reconciliationOutcome="completed" | "not_executed" | "partial")`。

---

## 4. 效果评估建议（对比单智能体基线）

启用主控模式处理复杂任务时，建议对照以下指标评估收益是否大于编排成本：
- 任务成功率与测试通过率；
- 人工接管/纠正次数、无效审查发现数与越权拦截次数；
- 重复动作与无进展轮数；
- 总轮数、token（含缓存命中）、耗时与回滚/返工成本。
