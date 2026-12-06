# Orchestration Protocol Rule — `magpie-tools-agy` (v4 / v0.11.0+)

> 仅当用户**明确要求进入“agy 主控模式”**时启用本协议。普通 `run` / `plan` / `review` / `session_*` / `job_*` 调用绝不自动升级为主控模式。

---

## 1. 角色分工

- **`agy`（主控者）**：运行在 `--mode plan --sandbox` 只读流式会话中，负责拆阶段、给单阶段指令、看证据调整计划和判定验收；无本地写权限，也不能提权或伪造审查。
- **DSH（执行负责人）**：校验指令范围与代码事实，完成阶段任务与测试，如实回传结构化报告；发生工作区写入且 `requireIndependentReview=true` 时，必须发起全新 `review` 会话复核（禁止复用主控 `conversationId`）再提交 `orch_report(independentReview=...)`。

---

## 2. 状态机与 `advancing` 异步推进

1. **防 55s 超时（`syncWaitMs` + `orch_status(waitMs)`）**：
   - `orch_start`、`orch_report`、`orch_control(resume/reject_approval)` 默认等待 `syncWaitMs = 42000`；
   - 若超时模型仍在思考，工具会返回 `state = "advancing"` 且后台保留进程继续推进；此时调用 `orch_status({ orchestrationId, waitMs: 30000 })` 长轮询直到进入 `awaiting_executor` / `awaiting_approval` / `paused` / 终态，或随时 `cancel` / `takeover` 中止。
   - 若进程意外中断在 `advancing` / `running`，重启重载后会安全转为 `paused (process_restarted_while_advancing)`，可直接 `resume`。
2. **报告幂等、契约检查与字段定义**：
   - 必须传 `orchestrationId`、`taskId`、`revision`、`status`（`done | partial | blocked | rejected`）、`summary`、`evidence`、`artifacts`、`verification`、`modifiedFiles`、`scopeObserved`、`stepsExecuted`。
   - `orch_report` 按规范化负载 SHA-256 对 `(taskId, revision)` 与 `independentReview` 判重：完全相同负载返回**最新实时状态**（`idempotentReplay: true`，首次快照在 `originalOutcome`）；同键异载抛出 `ORCHESTRATION_IDEMPOTENCY_CONFLICT`。
   - `readOnly=true` 下声明非空 `modifiedFiles`、`writableScope` 外修改或 `scopeObserved=false` 会拦截进入 `paused (contract_scope_violation)`。
   - 字段精确口径：
     - `currentTaskStatus`：反映当前阶段真实语义（`in_flight` / `awaiting_approval` / `completed` / `partial` / `rejected` / `blocked` / `paused_before_dispatch` / `reconciling` / `canceled` / `taken_over`；其中 pre-dispatch 取消显示 `canceled` / `taken_over`，若上一阶段已处于 `partial`/`rejected` 后再取消则保留该阶段最后结果状态）。
     - `budget.taskAttempts`：该 `taskId` 提交报告的总次数（含 `done`）；`budget.taskNonDoneAttempts`：非 `done` 提交次数；`budget.taskRetries`：扣除“首次零步零证据 `partial`”后的实际重试次数。
3. **暂停恢复、审批与崩溃核验**：
   - `orch_control(action="resume")` 支持 `extraPhases`、`extraTaskRetries`、`extraExecutorSteps`、`extraTokens`、`extraDurationMs`（扣除暂停耗时后的有效活跃时长 `activeElapsedMs`）、`resetNoProgress=true`。未解除全部 `pauseReasons[]` 时会拒绝开门禁并抛 `ORCHESTRATION_BUDGET_STILL_EXHAUSTED`。
   - `reject_approval` 与独立审查退回在发往主控前均记录 `synthetic_report_dispatched`。
   - 进程重启若存在 `in_flight` 任务，状态转为 `needs_reconciliation`；须先核验工作区后调用 `orch_control(action="reconcile", reconciliationOutcome="completed" | "not_executed" | "partial")`。
   - `cancel` / `takeover` 释放会话但不自动回滚已发生修改；终态重复调用返回 `idempotentNoop: true`。
   - 超 200 条历史事件时，`orch_events` 自动从 `.events.ndjson` 按 `sinceSeq` 回读。
