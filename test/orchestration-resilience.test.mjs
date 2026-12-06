import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgyRuntime } from "../lib/plugin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MOCK_AGY = path.join(__dirname, "mock-agy.mjs");

function makeRuntime(extraOptions = {}) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-res-"));
  const stateDir = path.join(logDir, "orchestrations");
  const runtime = createAgyRuntime(
    { directory: ROOT },
    {
      agyBin: MOCK_AGY,
      logDir,
      orchestrationStateDir: stateDir,
      ...extraOptions,
    },
    {}
  );
  return { runtime, logDir, stateDir };
}

test("v0.11.0 突破 55s 超时：syncWaitMs 转 advancing 后台不杀进程 -> orch_status(waitMs) 拿回新指令并支持中途 cancel", async (t) => {
  const { runtime, logDir } = makeRuntime({ maxActiveOrchestrations: 2 });
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. maxPhases=1 -> 暂停 -> resume(extraPhases=3, syncWaitMs=250) 命中 1500ms 慢响应，返回 state='advancing'
  const s1 = await runtime.tools.orch_start.execute({
    goal: "[ORCH_SLOW_RESUME] [ORCH_READONLY] Advancing async resume test",
    cwd: ROOT,
    maxPhases: 1,
    requireIndependentReview: false,
  });
  assert.equal(s1.state, "awaiting_executor");

  const paused = await runtime.tools.orch_report.execute({
    orchestrationId: s1.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Stage 1 done [ORCH_SLOW_RESUME]",
    evidence: ["ev-1"],
  });
  assert.equal(paused.state, "paused");
  assert.equal(paused.pauseReason, "budget_phases_exhausted");

  // 即使外层调用带 AbortSignal 撤销单次等待，后台推进也不应被掐死
  const callerAc = new AbortController();
  const resuming = await runtime.tools.orch_control.execute(
    {
      orchestrationId: s1.orchestrationId,
      action: "resume",
      extraPhases: 3,
      syncWaitMs: 250,
    },
    { abort: callerAc.signal }
  );
  assert.equal(resuming.state, "advancing");
  assert.equal(resuming.advancingMeta?.source, "executor_report");

  // advancing 期间提交新 report 被 ORHESTRATION_ADVANCING 拦截
  await assert.rejects(
    () =>
      runtime.tools.orch_report.execute({
        orchestrationId: s1.orchestrationId,
        taskId: "task-001",
        revision: 1,
        status: "done",
        summary: "Conflicting concurrent report",
      }),
    (err) => err.code === "ORCHESTRATION_IDEMPOTENCY_CONFLICT" || err.code === "ORCHESTRATION_ADVANCING"
  );

  // 通过 orch_status(waitMs=5000) 等待后台落定，应直接获得 task-002
  const polled = await runtime.tools.orch_status.execute({
    orchestrationId: s1.orchestrationId,
    waitMs: 5_000,
  });
  assert.equal(polled.state, "awaiting_executor");
  assert.equal(polled.currentDirective.taskId, "task-002");

  // 完成编排
  const fin = await runtime.tools.orch_report.execute({
    orchestrationId: s1.orchestrationId,
    taskId: "task-002",
    revision: 1,
    status: "done",
    summary: "Stage 2 done",
    evidence: ["ev-2"],
  });
  assert.equal(fin.state, "completed");

  // 2. start() 超 syncWaitMs 转 advancing，随后在中途 cancel -> 干净中止、零残留且 sessions.stats 闭合
  const s2 = await runtime.tools.orch_start.execute({
    goal: "[ORCH_SLOW_ALL] [ORCH_READONLY] Cancel while advancing",
    cwd: ROOT,
    syncWaitMs: 250,
  });
  assert.equal(s2.state, "advancing");

  const canceled = await runtime.tools.orch_control.execute({
    orchestrationId: s2.orchestrationId,
    action: "cancel",
    reason: "Cancel slow start mid-flight",
  });
  assert.equal(canceled.state, "canceled");
  assert.equal(canceled.sessionActive, false);

  const sysSnap = await runtime.tools.status.execute({});
  assert.equal(sysSnap.sessions.activeCount, 0);
  assert.equal(sysSnap.sessions.stats.accountingInvariantOk, true);
  assert.equal(sysSnap.sessions.stats.totalOpened, sysSnap.sessions.stats.totalClosed);
  assert.equal(sysSnap.concurrency.accountingInvariantOk, true);
});

test("v0.11.0 故障注入矩阵：report/resume 中途崩溃或外部 abort 事务化回滚、幂等不双倍扣预算、cancel 不报 not_found", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. report 途中底层 agy 进程 exit 1 崩溃 -> 落回 paused(orchestrator_turn_error)，且 completedReports 已保留防重发双倍扣预算
  const s1 = await runtime.tools.orch_start.execute({
    goal: "[ORCH_CRASH_ONCE_ON_REPORT] [ORCH_READONLY] Crash on turn 2 recovery",
    cwd: ROOT,
    requireIndependentReview: false,
  });
  assert.equal(s1.state, "awaiting_executor");

  const reportPayload = {
    orchestrationId: s1.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Stage 1 done before turn 2 crash",
    evidence: ["ev-1"],
    stepsExecuted: 2,
  };
  const crashed = await runtime.tools.orch_report.execute(reportPayload);
  assert.equal(crashed.state, "paused");
  assert.equal(crashed.pauseReason, "orchestrator_turn_error");
  assert.equal(crashed.sessionActive, false);
  assert.equal(crashed.budget.executorStepsUsed, 2);

  // 重发同份 reportPayload 走精确幂等，绝不双倍累加 executorStepsUsed
  const replayAfterCrash = await runtime.tools.orch_report.execute(reportPayload);
  assert.equal(replayAfterCrash.idempotentReplay, true);
  assert.equal(replayAfterCrash.budget.executorStepsUsed, 2);

  // 会话统计必须保持闭合（abort/process failure 都计入 totalClosed，且 cancel 不产生 not_found close 失败）
  let st = await runtime.tools.status.execute({});
  assert.equal(st.sessions.activeCount, 0);
  assert.equal(st.sessions.stats.accountingInvariantOk, true);
  assert.ok(st.sessions.stats.totalProcessFailed >= 1);

  // 调用 resume 恢复并完成
  const resumed = await runtime.tools.orch_control.execute({
    orchestrationId: s1.orchestrationId,
    action: "resume",
  });
  assert.equal(resumed.state, "awaiting_executor");
  assert.equal(resumed.currentDirective.taskId, "task-002");

  const fin = await runtime.tools.orch_report.execute({
    orchestrationId: s1.orchestrationId,
    taskId: "task-002",
    revision: 1,
    status: "done",
    summary: "Stage 2 done after crash recovery",
    evidence: ["ev-2"],
  });
  assert.equal(fin.state, "completed");

  // 2. resume 途中再次崩溃 -> 安全回到 paused(orchestrator_turn_error)，再 cancel 不得产生 orchestrator_session_close_failed
  const s2 = await runtime.tools.orch_start.execute({
    goal: "[ORCH_CRASH_ON_RECONNECT] [ORCH_READONLY] Crash on resume reconnect",
    cwd: ROOT,
    maxPhases: 1,
  });
  await runtime.tools.orch_report.execute({
    orchestrationId: s2.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Stage 1 done [ORCH_CRASH_ON_RECONNECT]",
    evidence: ["ev-1"],
  });
  const crashResume = await runtime.tools.orch_control.execute({
    orchestrationId: s2.orchestrationId,
    action: "resume",
    extraPhases: 2,
  });
  assert.equal(crashResume.state, "paused");
  assert.equal(crashResume.pauseReason, "orchestrator_turn_error");
  assert.equal(crashResume.sessionActive, false);

  const cancelAfterCrash = await runtime.tools.orch_control.execute({
    orchestrationId: s2.orchestrationId,
    action: "cancel",
  });
  assert.equal(cancelAfterCrash.state, "canceled");

  const evts2 = await runtime.tools.orch_events.execute({ orchestrationId: s2.orchestrationId });
  assert.equal(
    evts2.events.some((e) => e.type === "orchestrator_session_close_failed"),
    false,
    "must not emit false close_failed on already-finalized session"
  );

  // 3. 验证 sessionManager.close 在 abort 后返回 alreadyClosed=true 且不报 not_found
  const sesOpened = await runtime.tools.session_open.execute({ initialPrompt: "hello" });
  const abortAc = new AbortController();
  const slowSend = runtime.tools.session_send.execute(
    { sessionId: sesOpened.sessionId, prompt: "[SLEEP:5000]" },
    { abort: abortAc.signal }
  );
  setTimeout(() => abortAc.abort(), 120);
  await assert.rejects(() => slowSend, /abort/i);

  const closeRes = await runtime.sessionManager.close(sesOpened.sessionId, "cleanup_after_abort");
  assert.equal(closeRes.closed, true);
  assert.equal(closeRes.alreadyClosed, true);

  st = await runtime.tools.status.execute({});
  assert.equal(st.sessions.activeCount, 0);
  assert.equal(st.sessions.stats.accountingInvariantOk, true);
  assert.ok(st.sessions.stats.totalAborted >= 1);
});

test("v0.11.0 状态×动作穷举矩阵：independentReview 强守卫/幂等与全结构化错误码", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 不存在 ID -> ORCHESTRATION_NOT_FOUND
  await assert.rejects(
    () => runtime.tools.orch_status.execute({ orchestrationId: "orch_000000000000" }),
    (err) => err.code === "ORCHESTRATION_NOT_FOUND"
  );

  // 2. awaiting_executor 下非法提 independentReview / approve / reconcile -> 全部带结构化错误码且不改变状态
  const s1 = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] State guard matrix",
    cwd: ROOT,
  });
  assert.equal(s1.state, "awaiting_executor");

  await assert.rejects(
    () =>
      runtime.tools.orch_report.execute({
        orchestrationId: s1.orchestrationId,
        independentReview: {
          reviewConversationId: "conv-indep-1",
          verdict: "approve",
          verifiedByExecutor: true,
          summary: "Bypass attempt",
        },
      }),
    (err) => err.code === "ORCHESTRATION_INVALID_STATE"
  );
  await assert.rejects(
    () => runtime.tools.orch_control.execute({ orchestrationId: s1.orchestrationId, action: "approve" }),
    (err) => err.code === "ORCHESTRATION_INVALID_STATE"
  );
  await assert.rejects(
    () =>
      runtime.tools.orch_control.execute({
        orchestrationId: s1.orchestrationId,
        action: "reconcile",
        reconciliationOutcome: "completed",
      }),
    (err) => err.code === "ORCHESTRATION_INVALID_STATE"
  );

  await runtime.tools.orch_control.execute({ orchestrationId: s1.orchestrationId, action: "cancel" });

  // 3. awaiting_independent_review 下的独立审查：禁止复用 conversationId -> 正常 approve 完成 -> 精确重放幂等 / 不同负载冲突
  const writableDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-ir-"));
  t.after(() => fs.rmSync(writableDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  fs.mkdirSync(path.join(writableDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(writableDir, "src", "target.mjs"), "export const v = 1;\n", "utf8");

  const s2 = await runtime.tools.orch_start.execute({
    goal: "[ORCH_SCOPED_WRITE] Independent review idempotency",
    cwd: writableDir,
    readOnly: false,
    writableScope: ["src/target.mjs"],
    requireIndependentReview: true,
  });
  const toReview = await runtime.tools.orch_report.execute({
    orchestrationId: s2.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Updated src/target.mjs",
    evidence: ["diff ok"],
    modifiedFiles: ["src/target.mjs"],
  });
  assert.equal(toReview.state, "awaiting_independent_review");

  await assert.rejects(
    () =>
      runtime.tools.orch_report.execute({
        orchestrationId: s2.orchestrationId,
        independentReview: {
          reviewConversationId: s2.conversationId,
          verdict: "approve",
          verifiedByExecutor: true,
          summary: "Same conversationId reuse",
        },
      }),
    (err) => err.code === "ORCHESTRATION_REVIEW_CONVERSATION_REUSED"
  );

  const reviewPayload = {
    reviewConversationId: "conv-indep-unique-1",
    verdict: "approve",
    p0Count: 0,
    p1Count: 0,
    p2Count: 0,
    verifiedByExecutor: true,
    summary: "All checks verified",
  };
  const revDone = await runtime.tools.orch_report.execute({
    orchestrationId: s2.orchestrationId,
    independentReview: reviewPayload,
  });
  assert.equal(revDone.state, "completed");

  const revReplay = await runtime.tools.orch_report.execute({
    orchestrationId: s2.orchestrationId,
    independentReview: reviewPayload,
  });
  assert.equal(revReplay.idempotentReplay, true);
  assert.equal(revReplay.state, "completed");

  await assert.rejects(
    () =>
      runtime.tools.orch_report.execute({
        orchestrationId: s2.orchestrationId,
        independentReview: { ...reviewPayload, summary: "Altered review summary" },
      }),
    (err) => err.code === "ORCHESTRATION_IDEMPOTENCY_CONFLICT"
  );
});

test("v0.11.0 预算与记账硬化：扣除暂停时间、extraDurationMs 一次成功、重连 token 增量去重", async (t) => {
  const { runtime, logDir } = makeRuntime({ maxActiveOrchestrations: 2 });
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. P1-3：先按 maxDurationMs=5000 暂停（5.1s），在 paused 状态停等待 > 600ms，再传 extraDurationMs=5000
  //    扣除暂停时长后应一次性恢复成功，不再因暂停耗时吃掉新预算而拒绝！
  const dur = await runtime.tools.orch_start.execute({
    goal: "[ORCH_SLOW_DURATION] [ORCH_READONLY] Pause duration deduction check",
    cwd: ROOT,
    maxDurationMs: 5_000,
    maxPhases: 6,
  });
  assert.equal(dur.state, "paused");
  assert.equal(dur.pauseReason, "budget_duration_exhausted");

  await new Promise((r) => setTimeout(r, 600));
  const resumedDur = await runtime.tools.orch_control.execute({
    orchestrationId: dur.orchestrationId,
    action: "resume",
    extraDurationMs: 5_000,
  });
  assert.equal(resumedDur.state, "awaiting_executor");
  assert.equal(resumedDur.currentDirective.taskId, "task-001");
  await runtime.tools.orch_control.execute({ orchestrationId: dur.orchestrationId, action: "cancel" });

  // 2. P1-5：重连后若 CLI 返回会话累计 total_tokens（1120 包含上次 1000），不得双算成 2120
  const tok = await runtime.tools.orch_start.execute({
    goal: "[ORCH_RECONNECT_CUMULATIVE_TOKENS] [ORCH_READONLY] Reconnect token dedup",
    cwd: ROOT,
    maxPhases: 1,
    requireIndependentReview: false,
  });
  assert.equal(tok.budget.totalTokensUsed, 1000);

  await runtime.tools.orch_report.execute({
    orchestrationId: tok.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Stage 1 done [ORCH_RECONNECT_CUMULATIVE_TOKENS]",
    evidence: ["ev"],
  });

  const tokResumed = await runtime.tools.orch_control.execute({
    orchestrationId: tok.orchestrationId,
    action: "resume",
    extraPhases: 3,
  });
  assert.equal(tokResumed.state, "awaiting_executor");
  assert.equal(tokResumed.budget.totalTokensUsed, 1120, "must deduplicate historical conversation tokens across reconnect");
  assert.equal(tokResumed.budget.taskAttempts["task-001"], 1);
  assert.equal(tokResumed.budget.taskNonDoneAttempts["task-001"] ?? 0, 0);
});

test("v0.11.0 安全边界与磁盘协同：modifiedFiles 越界拦截、重启 advancing 恢复、多实例共享状态与 >200 事件 NDJSON 回读", async (t) => {
  const writableDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-sec-"));
  const { runtime, logDir, stateDir } = makeRuntime({ maxActiveOrchestrations: 4 });
  let rt2 = null;
  t.after(async () => {
    await runtime.shutdown();
    await rt2?.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(writableDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. P1-6：readOnly=true 下上报 modifiedFiles -> contract_scope_violation 立即拦截暂停
  const sRo = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Detect undeclared mutation in readOnly contract",
    cwd: ROOT,
    readOnly: true,
  });
  const roViolated = await runtime.tools.orch_report.execute({
    orchestrationId: sRo.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Accidentally touched README.md",
    modifiedFiles: ["README.md"],
  });
  assert.equal(roViolated.state, "paused");
  assert.equal(roViolated.pauseReason, "contract_scope_violation");
  await runtime.tools.orch_control.execute({ orchestrationId: sRo.orchestrationId, action: "cancel" });

  // 2. P1-6：writableScope 外的文件或 scopeObserved=false 均拦截
  fs.mkdirSync(path.join(writableDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(writableDir, "src", "target.mjs"), "export const a = 1;\n", "utf8");
  const sWs = await runtime.tools.orch_start.execute({
    goal: "[ORCH_SCOPED_WRITE] Writable scope enforcement",
    cwd: writableDir,
    readOnly: false,
    writableScope: ["src/target.mjs"],
  });
  const wsViolated = await runtime.tools.orch_report.execute({
    orchestrationId: sWs.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Edited file outside writableScope",
    modifiedFiles: ["package.json"],
    scopeObserved: true,
  });
  assert.equal(wsViolated.state, "paused");
  assert.equal(wsViolated.pauseReason, "contract_scope_violation");
  await runtime.tools.orch_control.execute({ orchestrationId: sWs.orchestrationId, action: "cancel" });

  // 3. P1-2 & P1-7：手动模拟磁盘上遗留 advancing 态由另一 runtime 实例加载 -> 自动转为 paused(process_restarted_while_advancing)，并支持跨实例刷新
  const sAdv = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Multi-instance & advancing restart recovery",
    cwd: ROOT,
  });
  const rawJsonPath = sAdv.stateFile;
  const rawState = JSON.parse(fs.readFileSync(rawJsonPath, "utf8"));
  rawState.state = "advancing";
  rawState.session.active = true;
  rawState.session.sessionId = "ses_dead9999";
  rawState.stateVersion = (rawState.stateVersion ?? 1) + 5;
  fs.writeFileSync(rawJsonPath, JSON.stringify(rawState, null, 2), "utf8");

  rt2 = createAgyRuntime(
    { directory: ROOT },
    { agyBin: MOCK_AGY, logDir, orchestrationStateDir: stateDir, maxActiveOrchestrations: 4 },
    {}
  );
  const recovered = await rt2.tools.orch_status.execute({ orchestrationId: sAdv.orchestrationId });
  assert.equal(recovered.state, "paused");
  assert.equal(recovered.pauseReason, "process_restarted_while_advancing");
  assert.equal(recovered.sessionActive, false);

  // 同一 orchestration 在 runtime1 刷新也同步为最新状态（P1-7）
  await new Promise((r) => setTimeout(r, 20));
  const refreshedInRt1 = await runtime.tools.orch_status.execute({ orchestrationId: sAdv.orchestrationId });
  assert.equal(refreshedInRt1.state, "paused");
  assert.equal(refreshedInRt1.pauseReason, "process_restarted_while_advancing");

  // 4. P2-2：超过 200 条事件时通过 .events.ndjson 从 seq=0 完整回读
  const evNdjsonPath = path.join(stateDir, `${sAdv.orchestrationId}.events.ndjson`);
  const syntheticLines = [];
  for (let seq = recovered.latestEventSeq + 1; seq <= 215; seq += 1) {
    syntheticLines.push(
      JSON.stringify({
        seq,
        at: new Date().toISOString(),
        orchestrationId: sAdv.orchestrationId,
        type: "synthetic_padding",
      })
    );
  }
  fs.appendFileSync(evNdjsonPath, `${syntheticLines.join("\n")}\n`, "utf8");
  const state2 = JSON.parse(fs.readFileSync(rawJsonPath, "utf8"));
  state2.events = state2.events.slice(-200);
  // 模拟内存仅保留最近 100 条（早于 200），测试 sinceSeq=0 仍从 NDJSON 回读 seq=1
  const padObjs = syntheticLines.map((l) => JSON.parse(l));
  state2.events = padObjs.slice(-100);
  state2.nextEventSeq = 216;
  state2.stateVersion = (state2.stateVersion ?? 1) + 5;
  fs.writeFileSync(rawJsonPath, JSON.stringify(state2, null, 2), "utf8");

  const fullHistory = await rt2.tools.orch_events.execute({
    orchestrationId: sAdv.orchestrationId,
    sinceSeq: 0,
    limit: 50,
  });
  assert.equal(fullHistory.events[0].seq, 1, "must read archived earlier events from NDJSON");
  assert.equal(fullHistory.hasMore, true);
  assert.equal(fullHistory.earliestAvailableSeq, 1);
});
