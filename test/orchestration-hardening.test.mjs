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
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-oh-"));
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

test("v0.9.0 P1：幂等冲突 / 过期指令 / 终态后报告错误码与 Single-Flight 并发控制", async (t) => {
  const { runtime, logDir, stateDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Idempotency & stale & terminal checks",
    cwd: ROOT,
    label: "oh-idemp",
    correlationId: "corr-oh-idemp-1",
    readOnly: true,
    requireIndependentReview: false,
  });

  const reportPayload = {
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Phase 1 exact report",
    evidence: ["ev-1"],
    artifacts: ["art-1"],
    verification: ["ver-1"],
    modifiedFiles: [],
    scopeObserved: true,
    stepsExecuted: 1,
  };

  // 1. 两个并发完全相同报告：Single-Flight 仅推进 1 次，另一路返回 idempotentReplay=true
  const [r1a, r1b] = await Promise.all([
    runtime.tools.orch_report.execute(reportPayload),
    runtime.tools.orch_report.execute(reportPayload),
  ]);
  const replays = [r1a, r1b].filter((x) => x.idempotentReplay === true).length;
  assert.equal(replays, 1, "exactly one concurrent duplicate must hit idempotentReplay");
  const stAfter1 = await runtime.tools.orch_status.execute({ orchestrationId: started.orchestrationId });
  assert.equal(stAfter1.budget.phasesUsed, 2);
  assert.equal(stAfter1.budget.executorStepsUsed, 1);
  assert.equal(stAfter1.currentDirective.taskId, "task-002");

  // 2. 相同键 (task-001:1)，但分别变更 summary / status / evidence / modifiedFiles / stepsExecuted -> 全部 ORCHESTRATION_IDEMPOTENCY_CONFLICT
  const conflictVariants = [
    { ...reportPayload, summary: "Different summary!" },
    { ...reportPayload, status: "partial" },
    { ...reportPayload, evidence: ["ev-different"] },
    { ...reportPayload, modifiedFiles: ["other.txt"] },
    { ...reportPayload, stepsExecuted: 2 },
  ];
  for (const variant of conflictVariants) {
    await assert.rejects(
      () => runtime.tools.orch_report.execute(variant),
      (err) => err.code === "ORCHESTRATION_IDEMPOTENCY_CONFLICT" && err.details?.idempotencyKey === "task-001:1"
    );
  }
  const stAfterConflicts = await runtime.tools.orch_status.execute({ orchestrationId: started.orchestrationId });
  assert.equal(stAfterConflicts.budget.phasesUsed, 2);
  assert.equal(stAfterConflicts.latestEventSeq, stAfter1.latestEventSeq);

  // 3. 当前在 task-002:1 时提交未保存过的过期指令 task-001:2 或 task-999:1 -> ORCHESTRATION_STALE_DIRECTIVE
  await assert.rejects(
    () =>
      runtime.tools.orch_report.execute({
        orchestrationId: started.orchestrationId,
        taskId: "task-001",
        revision: 2,
        status: "done",
        summary: "Stale task-001 rev 2",
      }),
    (err) =>
      err.code === "ORCHESTRATION_STALE_DIRECTIVE" &&
      err.details?.expectedTaskId === "task-002" &&
      err.details?.expectedRevision === 1
  );

  // 4. 正常提交 task-002:1 推进至 completed
  const doneRes = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-002",
    revision: 1,
    status: "done",
    summary: "Phase 2 done",
    evidence: ["ev-2"],
  });
  assert.equal(doneRes.state, "completed");

  // 5. completed 后提交新 task-003 报告 -> ORCHESTRATION_TERMINAL_STATE 且 session 仍为 0
  await assert.rejects(
    () =>
      runtime.tools.orch_report.execute({
        orchestrationId: started.orchestrationId,
        taskId: "task-003",
        revision: 1,
        status: "done",
        summary: "After completed",
      }),
    (err) => err.code === "ORCHESTRATION_TERMINAL_STATE"
  );
  assert.equal(runtime.sessionManager.snapshot().activeCount, 0);

  // 6. 模拟进程重启后重新从磁盘加载同一 orchestration，再重放 task-001:1 -> 仍精确重放不重复推进；冲突负载 -> 仍拒绝冲突
  const rt2 = createAgyRuntime(
    { directory: ROOT },
    { agyBin: MOCK_AGY, logDir, orchestrationStateDir: stateDir },
    {}
  );
  t.after(() => rt2.shutdown());

  const diskReplay = await rt2.tools.orch_report.execute(reportPayload);
  assert.equal(diskReplay.idempotentReplay, true);
  // F2：重放旧键应返回实时终态（completed, phasesUsed=3），并在 originalOutcome 中保留首次记录快照
  assert.equal(diskReplay.state, "completed");
  assert.equal(diskReplay.budget.phasesUsed, 3);
  assert.equal(diskReplay.originalOutcome.state, "awaiting_executor");
  assert.equal(diskReplay.originalOutcome.phasesUsed, 2);

  await assert.rejects(
    () => rt2.tools.orch_report.execute({ ...reportPayload, summary: "Tamper after restart" }),
    (err) => err.code === "ORCHESTRATION_IDEMPOTENCY_CONFLICT"
  );
});

test("v0.9.0 P2+P3：终态与关闭事件、报告证据摘要脱敏、实际生效安全快照及 updatedAt/lastEventAt 单调性", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Audit & security & timestamp check",
    cwd: ROOT,
    label: "oh-audit",
    correlationId: "corr-oh-audit",
    readOnly: true,
    requireIndependentReview: false,
  });
  assert.ok(started.updatedAt >= started.lastEventAt);

  // 提交包含敏感凭据模式的摘要与 evidence，检验脱敏与摘要
  const mid = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Checked header Bearer supersecrettoken123 and sk-abcdefghijklmno123456",
    evidence: ["oauth_token=my_secret_value_999 verified", "clean evidence item"],
    verification: ["byte check ok"],
    artifacts: ["artifact-ref-1"],
  });
  assert.equal(mid.state, "awaiting_executor");
  assert.ok(mid.updatedAt >= mid.lastEventAt, "intermediate updatedAt must not lag behind lastEventAt");

  // 精确重放应保留原 updatedAt 而另附 replayedAt
  const replayMid = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Checked header Bearer supersecrettoken123 and sk-abcdefghijklmno123456",
    evidence: ["oauth_token=my_secret_value_999 verified", "clean evidence item"],
    verification: ["byte check ok"],
    artifacts: ["artifact-ref-1"],
  });
  assert.equal(replayMid.idempotentReplay, true);
  assert.equal(replayMid.updatedAt, mid.updatedAt);
  assert.ok(replayMid.replayedAt);

  const fin = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-002",
    revision: 1,
    status: "done",
    summary: "Phase 2 clean",
    evidence: ["ok"],
  });
  assert.equal(fin.state, "completed");
  assert.equal(fin.sessionId, null);
  assert.equal(fin.sessionActive, false);
  assert.ok(fin.updatedAt >= fin.lastEventAt);

  // 重复查询 status / events 不得追加任何新事件
  const evtsWithout = await runtime.tools.orch_events.execute({
    orchestrationId: started.orchestrationId,
    includeEvidence: false,
  });
  const seqBeforeRepeatQuery = evtsWithout.latestEventSeq;
  await runtime.tools.orch_status.execute({ orchestrationId: started.orchestrationId });
  const evtsWith = await runtime.tools.orch_events.execute({
    orchestrationId: started.orchestrationId,
    includeEvidence: true,
  });
  assert.equal(evtsWith.latestEventSeq, seqBeforeRepeatQuery);

  // 检验 orchestration_created & orchestrator_session_opened 实际生效 security 快照
  const createdEvt = evtsWith.events.find((e) => e.type === "orchestration_created");
  const openedEvt = evtsWith.events.find((e) => e.type === "orchestrator_session_opened");
  assert.deepEqual(createdEvt.security, {
    mode: "plan",
    sandbox: true,
    readOnly: true,
    dangerouslySkipPermissions: false,
    cwd: ROOT,
    addDirs: [],
    allowedPaths: [ROOT],
    writableScope: [],
    requireIndependentReview: false,
  });
  assert.equal(openedEvt.security.mode, "plan");
  assert.equal(openedEvt.security.sandbox, true);
  assert.equal(openedEvt.security.dangerouslySkipPermissions, false);

  // 检验 executor_report_received 摘要、hash、ref 与 includeEvidence 脱敏
  const reportEvt = evtsWith.events.find(
    (e) => e.type === "executor_report_received" && e.taskId === "task-001"
  );
  assert.match(reportEvt.reportSummary, /Bearer \[REDACTED\]/);
  assert.match(reportEvt.reportSummary, /sk-\[REDACTED\]/);
  assert.ok(!reportEvt.reportSummary.includes("supersecrettoken123"));
  assert.equal(reportEvt.reportSha256.length, 64);
  assert.equal(reportEvt.evidenceSha256.length, 64);
  assert.equal(reportEvt.reportRef, `report:${started.orchestrationId}:task-001:r1`);
  assert.ok(reportEvt.reportEvidence);
  assert.ok(!JSON.stringify(reportEvt.reportEvidence).includes("my_secret_value_999"));
  // includeEvidence=false 时不附加 reportEvidence
  const rawReportEvt = evtsWithout.events.find(
    (e) => e.type === "executor_report_received" && e.taskId === "task-001"
  );
  assert.equal(rawReportEvt.reportEvidence, undefined);

  // 检验正常 done 终态顺序：orchestration_completed -> orchestrator_session_closed（且保留历史真实 sessionId）
  const compIdx = evtsWith.events.findIndex((e) => e.type === "orchestration_completed");
  const closedIdx = evtsWith.events.findIndex((e) => e.type === "orchestrator_session_closed");
  assert.ok(compIdx !== -1 && closedIdx > compIdx, "orchestration_completed must precede orchestrator_session_closed");
  const compEvt = evtsWith.events[compIdx];
  const closedEvt = evtsWith.events[closedIdx];
  assert.equal(compEvt.outcome, "completed");
  assert.equal(compEvt.phasesUsed, 3);
  assert.equal(compEvt.executorStepsUsed, 2);
  assert.equal(closedEvt.sessionId, started.sessionId);
  assert.equal(closedEvt.closed, true);
});

test("v0.9.0 生命周期与关闭失败审计：pause->resume 与 session close 异常不伪报成功", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Pause resume & close failure check",
    cwd: ROOT,
  });

  const paused = await runtime.tools.orch_control.execute({
    orchestrationId: started.orchestrationId,
    action: "pause",
    reason: "User inspection break",
  });
  assert.equal(paused.state, "paused");
  assert.equal(paused.sessionActive, false);

  await assert.rejects(
    () =>
      runtime.tools.orch_report.execute({
        orchestrationId: started.orchestrationId,
        taskId: "task-001",
        revision: 1,
        status: "done",
        summary: "While paused",
      }),
    (err) => err.code === "ORCHESTRATION_PAUSED"
  );

  const resumed = await runtime.tools.orch_control.execute({
    orchestrationId: started.orchestrationId,
    action: "resume",
  });
  assert.equal(resumed.state, "awaiting_executor");
  assert.equal(resumed.currentDirective.taskId, "task-001");
  assert.equal(resumed.currentDirective.revision, 1);
  assert.equal(resumed.sessionActive, true);

  // 注入一次 sessionManager.close 异常，验证事件明确记录 orchestrator_session_close_failed 而非伪报成功
  const origClose = runtime.sessionManager.close.bind(runtime.sessionManager);
  runtime.sessionManager.close = async (sid, reason) => {
    await origClose(sid, reason);
    throw new Error("Simulated handle close error");
  };

  const canceled = await runtime.tools.orch_control.execute({
    orchestrationId: started.orchestrationId,
    action: "cancel",
    reason: "Test close failure reporting",
  });
  assert.equal(canceled.state, "canceled");
  assert.match(canceled.lastErrorSummary, /Simulated handle close error/);

  const evts = await runtime.tools.orch_events.execute({ orchestrationId: started.orchestrationId });
  assert.ok(evts.events.some((e) => e.type === "orchestration_canceled"));
  assert.ok(evts.events.some((e) => e.type === "orchestrator_session_close_failed"));
});

test("v0.9.0 审批/预算/恢复全矩阵：requireApprovalFor、maxTaskRetries/maxTotalTokens/maxDurationMs、三类 reconcile 与旧版 0.8.1 状态兼容", async (t) => {
  const { runtime, logDir, stateDir } = makeRuntime({ maxActiveOrchestrations: 4 });
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. requireApprovalFor: ["write-scoped"] -> 未批准前阻塞 -> 批准后放行
  const tempWork = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-writable-"));
  t.after(() => fs.rmSync(tempWork, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const targetDir = path.join(tempWork, "src");
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, "target.mjs"), "export const x = 1;\n", "utf8");

  const reqAppr = await runtime.tools.orch_start.execute({
    goal: "[ORCH_SCOPED_WRITE] Require explicit approval for write-scoped",
    cwd: tempWork,
    readOnly: false,
    writableScope: ["src/target.mjs"],
    requireApprovalFor: ["write-scoped"],
    requireIndependentReview: false,
  });
  assert.equal(reqAppr.state, "awaiting_approval");
  assert.ok(reqAppr.pendingApproval.violations.some((v) => v.code === "require_approval_for_matched"));

  const approved = await runtime.tools.orch_control.execute({
    orchestrationId: reqAppr.orchestrationId,
    action: "approve",
    approver: "qa-lead",
  });
  assert.equal(approved.state, "awaiting_executor");
  await runtime.tools.orch_control.execute({ orchestrationId: reqAppr.orchestrationId, action: "cancel" });

  // 2. maxTaskRetries=0 -> rejected 报告立即触发 budget_task_retries_exhausted，并可通过 extraTaskRetries 恢复推进
  const retryCap = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] maxTaskRetries cap check",
    cwd: ROOT,
    maxTaskRetries: 0,
  });
  const pausedByRetry = await runtime.tools.orch_report.execute({
    orchestrationId: retryCap.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "rejected",
    summary: "Rejected instruction triggers retry budget exhaustion",
    evidence: ["rejected evidence"],
  });
  assert.equal(pausedByRetry.state, "paused");
  assert.equal(pausedByRetry.pauseReason, "budget_task_retries_exhausted");
  assert.equal(pausedByRetry.currentTaskStatus, "rejected");
  assert.equal(pausedByRetry.sessionActive, false);
  await runtime.tools.orch_control.execute({ orchestrationId: retryCap.orchestrationId, action: "cancel" });

  // 3. F3：maxTotalTokens=1000 首轮即超过阈值，应在 orch_start 首轮直接安全 paused 而不派发 awaiting_executor
  const tokCap = await runtime.tools.orch_start.execute({
    goal: "[ORCH_HIGH_TOKEN] [ORCH_READONLY] maxTotalTokens first-turn cap check",
    cwd: ROOT,
    maxTotalTokens: 1000,
    maxPhases: 8,
  });
  assert.equal(tokCap.state, "paused");
  assert.equal(tokCap.pauseReason, "budget_tokens_exhausted");
  assert.deepEqual(tokCap.pauseReasons, ["budget_tokens_exhausted"]);
  assert.equal(tokCap.currentDirective, null);
  assert.ok(tokCap.budget.totalTokensUsed >= 1000);
  assert.equal(tokCap.sessionActive, false);

  const tokResumed = await runtime.tools.orch_control.execute({
    orchestrationId: tokCap.orchestrationId,
    action: "resume",
    extraTokens: 2000,
  });
  assert.equal(tokResumed.state, "awaiting_executor");
  assert.equal(tokResumed.currentDirective.taskId, "task-001");
  await runtime.tools.orch_control.execute({ orchestrationId: tokCap.orchestrationId, action: "cancel" });

  // 3b. F3：maxDurationMs=5000 首轮超过墙钟时长阈值，同样首轮直接 paused
  const durCap = await runtime.tools.orch_start.execute({
    goal: "[ORCH_SLOW_DURATION] [ORCH_READONLY] maxDurationMs first-turn cap check",
    cwd: ROOT,
    maxDurationMs: 5_000,
    maxPhases: 8,
  });
  assert.equal(durCap.state, "paused");
  assert.equal(durCap.pauseReason, "budget_duration_exhausted");
  assert.equal(durCap.currentDirective, null);
  assert.equal(durCap.sessionActive, false);
  await runtime.tools.orch_control.execute({ orchestrationId: durCap.orchestrationId, action: "cancel" });

  // 4. 崩溃恢复 not_executed 与 partial 两条独立路径
  const cr1 = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Reconcile not_executed check",
    cwd: ROOT,
  });
  const cr2 = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Reconcile partial check",
    cwd: ROOT,
  });
  await runtime.sessionManager.closeAll("crash_sim");

  const rtRecovered = createAgyRuntime(
    { directory: ROOT },
    { agyBin: MOCK_AGY, logDir, orchestrationStateDir: stateDir, maxActiveOrchestrations: 4 },
    {}
  );
  t.after(() => rtRecovered.shutdown());

  const recNotExec = await rtRecovered.tools.orch_control.execute({
    orchestrationId: cr1.orchestrationId,
    action: "reconcile",
    reconciliationOutcome: "not_executed",
  });
  assert.equal(recNotExec.state, "awaiting_executor");
  assert.equal(recNotExec.currentDirective.taskId, "task-001");

  const recPartial = await rtRecovered.tools.orch_control.execute({
    orchestrationId: cr2.orchestrationId,
    action: "reconcile",
    reconciliationOutcome: "partial",
    modifiedFiles: ["partial.tmp"],
  });
  assert.equal(recPartial.state, "paused");
  assert.equal(recPartial.pauseReason, "reconciled_partial_awaiting_report");
  assert.deepEqual(recPartial.recordedMutations, ["partial.tmp"]);

  // 5. 兼容性测试：直接读取缺少 payloadHash / lastEventAt / security 的 0.8.1 风格旧状态 JSON
  const legacyId = "orch_008100001122";
  const legacyState = {
    orchestrationId: legacyId,
    protocolVersion: 1,
    label: "legacy-081",
    correlationId: "corr-legacy-081",
    state: "completed",
    pauseReason: null,
    contract: {
      goal: "Legacy v0.8.1 goal",
      cwd: ROOT,
      addDirs: [],
      allowedPaths: [ROOT],
      writableScope: [],
      readOnly: true,
      forbiddenActions: [],
      requireApprovalFor: [],
      requireIndependentReview: false,
      constraints: [],
      acceptanceCriteria: [],
      knownConclusions: [],
    },
    budget: {
      maxPhases: 4,
      maxTaskRetries: 1,
      maxNoProgressRounds: 2,
      maxTotalTokens: 60000,
      maxDurationMs: 300000,
      maxExecutorSteps: 10,
      phasesUsed: 2,
      executorStepsUsed: 1,
      totalTokensUsed: 12000,
      noProgressStreak: 0,
      repeatedDirectiveStreak: 0,
      taskRetries: {},
    },
    session: {
      sessionId: null,
      conversationId: "conv-legacy-081",
      requestedModel: null,
      requestedEffort: null,
      resolvedModel: "gemini-4-neon-high",
      resolvedModelLabel: "Gemini 4 Neon (High)",
      resolvedEffort: "high",
      agent: null,
      active: false,
    },
    currentTask: {
      taskId: "task-002",
      revision: 1,
      phase: "finalize",
      status: "completed",
      directive: null,
    },
    pendingApproval: null,
    independentReview: { required: false, status: "not_needed", record: null },
    recordedMutations: [],
    artifacts: [],
    completedReports: {
      "task-001:1": {
        report: {
          taskId: "task-001",
          revision: 1,
          status: "done",
          summary: "Legacy summary",
          evidence: ["legacy-ev"],
          artifacts: [],
          verification: [],
          issues: [],
          modifiedFiles: [],
          scopeObserved: true,
        },
        responseSnapshot: {
          orchestrationId: legacyId,
          state: "awaiting_executor",
          budget: { phasesUsed: 2 },
        },
        recordedAt: "2026-12-06T03:32:03.248Z",
      },
    },
    events: [
      {
        seq: 1,
        at: "2026-12-06T03:31:07.323Z",
        orchestrationId: legacyId,
        type: "orchestration_created",
        state: "running",
      },
    ],
    nextEventSeq: 2,
    createdAt: "2026-12-06T03:31:07.323Z",
    createdAtMs: 1765000000000,
    updatedAt: "2026-12-06T03:33:15.076Z",
    finishedAt: "2026-12-06T03:33:15.076Z",
  };
  fs.writeFileSync(path.join(stateDir, `${legacyId}.json`), JSON.stringify(legacyState, null, 2), "utf8");

  const legacyStatus = await rtRecovered.tools.orch_status.execute({ orchestrationId: legacyId });
  assert.equal(legacyStatus.state, "completed");
  assert.equal(legacyStatus.lastEventAt, "2026-12-06T03:31:07.323Z");

  // 绝不篡改历史事件
  const legacyEvents = await rtRecovered.tools.orch_events.execute({
    orchestrationId: legacyId,
    includeEvidence: true,
  });
  assert.equal(legacyEvents.events.length, 1);
  assert.equal(legacyEvents.events[0].type, "orchestration_created");

  // 对旧记录的精确重放正常，且篡改负载触发 CONFLICT
  const legacyReplay = await rtRecovered.tools.orch_report.execute({
    orchestrationId: legacyId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Legacy summary",
    evidence: ["legacy-ev"],
  });
  assert.equal(legacyReplay.idempotentReplay, true);

  await assert.rejects(
    () =>
      rtRecovered.tools.orch_report.execute({
        orchestrationId: legacyId,
        taskId: "task-001",
        revision: 1,
        status: "done",
        summary: "Altered legacy summary",
        evidence: ["legacy-ev"],
      }),
    (err) => err.code === "ORCHESTRATION_IDEMPOTENCY_CONFLICT"
  );
});

test("v0.10.0 F1+F2+R1+R3：预算暂停 resume 闭环派发新指令、未扩容拒绝恢复、多原因 pauseReasons、实时重放与终态 no-op", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 同时触发 budget_phases_exhausted + budget_executor_steps_exhausted（R1）
  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] F1 resume dispatch & F2 live replay & R1/R3 check",
    cwd: ROOT,
    maxPhases: 1,
    maxExecutorSteps: 1,
    requireIndependentReview: false,
  });
  assert.equal(started.state, "awaiting_executor");
  assert.equal(started.currentDirective.taskId, "task-001");

  const report1 = {
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Stage 1 finished",
    evidence: ["ev-stage-1"],
    stepsExecuted: 1,
  };
  const paused = await runtime.tools.orch_report.execute(report1);
  assert.equal(paused.state, "paused");
  assert.equal(paused.pauseReason, "budget_phases_exhausted");
  assert.deepEqual(paused.pauseReasons, ["budget_phases_exhausted", "budget_executor_steps_exhausted"]);
  assert.equal(paused.sessionActive, false);

  // 2. 只传 extraPhases 未解除 executorSteps 限制 -> 抛 ORCHESTRATION_BUDGET_STILL_EXHAUSTED 且绝不开空闲 session
  await assert.rejects(
    () =>
      runtime.tools.orch_control.execute({
        orchestrationId: started.orchestrationId,
        action: "resume",
        extraPhases: 2,
      }),
    (err) =>
      err.code === "ORCHESTRATION_BUDGET_STILL_EXHAUSTED" &&
      err.details?.pauseReasons?.includes("budget_executor_steps_exhausted")
  );
  assert.equal(runtime.sessionManager.snapshot().activeCount, 0);

  // 3. F1：同时传 extraPhases + extraExecutorSteps -> 恢复后直接向主控送出待续报告并派发 task-002
  const resumed = await runtime.tools.orch_control.execute({
    orchestrationId: started.orchestrationId,
    action: "resume",
    extraPhases: 3,
    extraExecutorSteps: 5,
  });
  assert.equal(resumed.state, "awaiting_executor");
  assert.equal(resumed.currentDirective.taskId, "task-002");
  assert.equal(resumed.currentTaskStatus, "in_flight");
  assert.equal(resumed.sessionActive, true);
  assert.deepEqual(resumed.pauseReasons, []);

  // 4. F2：在 resume 之后重放 task-001:1 -> 返回最新实时 state='awaiting_executor' 与 task-002，而非旧 paused 快照
  const replayAfterResume = await runtime.tools.orch_report.execute(report1);
  assert.equal(replayAfterResume.idempotentReplay, true);
  assert.equal(replayAfterResume.state, "awaiting_executor");
  assert.equal(replayAfterResume.currentDirective.taskId, "task-002");
  assert.equal(replayAfterResume.sessionId, resumed.sessionId);
  assert.equal(replayAfterResume.latestEventSeq, resumed.latestEventSeq);
  assert.equal(replayAfterResume.originalOutcome.state, "paused");
  assert.equal(replayAfterResume.originalOutcome.pauseReason, "budget_phases_exhausted");

  // 5. 提交 task-002 推进至 completed 并测试终态后重放 & 终态 cancel no-op (R3)
  const completed = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-002",
    revision: 1,
    status: "done",
    summary: "Stage 2 finished",
    evidence: ["ev-stage-2"],
    stepsExecuted: 1,
  });
  assert.equal(completed.state, "completed");
  assert.equal(completed.sessionActive, false);
  assert.equal(runtime.sessionManager.snapshot().activeCount, 0);

  const replayAfterCompleted = await runtime.tools.orch_report.execute(report1);
  assert.equal(replayAfterCompleted.idempotentReplay, true);
  assert.equal(replayAfterCompleted.state, "completed");
  assert.ok(replayAfterCompleted.finishedAt);

  const seqBeforeNoop = completed.latestEventSeq;
  const noopCancel = await runtime.tools.orch_control.execute({
    orchestrationId: started.orchestrationId,
    action: "cancel",
  });
  assert.equal(noopCancel.state, "completed");
  assert.equal(noopCancel.idempotentNoop, true);
  assert.equal(noopCancel.noopReason, "already_in_terminal_state_completed");
  assert.equal(noopCancel.latestEventSeq, seqBeforeNoop);
});

test("v0.10.0 F4+F5+F6+R2：currentTaskStatus 精确语义、partial 零步不消耗 taskRetries、approval-required 无噪音违规与 reject_approval 合成审计事件", async (t) => {
  const { runtime, logDir } = makeRuntime({ maxActiveOrchestrations: 4 });
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. F5：单次 partial + stepsExecuted=0 + 无新证据 -> 触发 no_progress_detected，而 taskRetries['task-001'] 保持 0
  const zeroPartial = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Zero-progress partial decoupling check",
    cwd: ROOT,
    maxNoProgressRounds: 1,
    maxTaskRetries: 1,
  });
  const pausedNoProg = await runtime.tools.orch_report.execute({
    orchestrationId: zeroPartial.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "partial",
    summary: "No tools executed yet",
    evidence: [],
    stepsExecuted: 0,
  });
  assert.equal(pausedNoProg.state, "paused");
  assert.equal(pausedNoProg.pauseReason, "no_progress_detected");
  assert.equal(pausedNoProg.currentTaskStatus, "partial");
  assert.equal(pausedNoProg.budget.taskRetries["task-001"] ?? 0, 0);
  assert.equal(pausedNoProg.budget.taskAttempts["task-001"], 1);

  // resetNoProgress=true 恢复继续推进
  const resumedNoProg = await runtime.tools.orch_control.execute({
    orchestrationId: zeroPartial.orchestrationId,
    action: "resume",
    resetNoProgress: true,
  });
  assert.equal(resumedNoProg.state, "awaiting_executor");
  assert.equal(resumedNoProg.currentDirective.taskId, "task-002");

  // cancel 后 currentTaskStatus 变为 canceled（F4）
  const canceledZero = await runtime.tools.orch_control.execute({
    orchestrationId: zeroPartial.orchestrationId,
    action: "cancel",
  });
  assert.equal(canceledZero.state, "canceled");
  assert.equal(canceledZero.currentTaskStatus, "canceled");

  // 2. F4：blocked directive -> currentTaskStatus='blocked'
  const blockedOrch = await runtime.tools.orch_start.execute({
    goal: "[ORCH_BLOCKED_FIRST] Blocked currentTaskStatus check",
    cwd: ROOT,
  });
  assert.equal(blockedOrch.state, "blocked");
  assert.equal(blockedOrch.currentTaskStatus, "blocked");

  // 3. R2 + F6：readOnly=true + approval-required 不得包含 readonly_contract_violation；
  //    reject_approval 需写入 synthetic_report_dispatched，且后续 done 带出 rejectedApprovalsCount
  const apprOrch = await runtime.tools.orch_start.execute({
    goal: "[ORCH_APPROVAL_REQUIRED] Approval & rejection audit check",
    cwd: ROOT,
    readOnly: true,
    requireIndependentReview: false,
  });
  assert.equal(apprOrch.state, "awaiting_approval");
  const violationCodes = apprOrch.pendingApproval.violations.map((v) => v.code);
  assert.ok(violationCodes.includes("orchestrator_requested_approval"));
  assert.equal(violationCodes.includes("readonly_contract_violation"), false);

  const afterReject = await runtime.tools.orch_control.execute({
    orchestrationId: apprOrch.orchestrationId,
    action: "reject_approval",
    approver: "security-reviewer",
    reason: "Privileged action rejected by policy",
  });
  assert.equal(afterReject.state, "completed");

  const evts = await runtime.tools.orch_events.execute({ orchestrationId: apprOrch.orchestrationId });
  const synEvt = evts.events.find((e) => e.type === "synthetic_report_dispatched");
  assert.ok(synEvt, "must record synthetic_report_dispatched before forwarding rejection to orchestrator");
  assert.equal(synEvt.source, "approval_rejected");
  assert.equal(synEvt.status, "rejected");
  assert.equal(synEvt.reportSha256.length, 64);

  const compEvt = evts.events.find((e) => e.type === "orchestration_completed");
  assert.equal(compEvt.rejectedApprovalsCount, 1);
  assert.equal(compEvt.completedAfterApprovalRejection, true);
});

test("v0.10.0 F1+F3 扩展恢复：跨轮 token 超限后 resume(extraTokens) 与 takeover 状态转换", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 首轮 120 tokens < 1000 正常启动；第 2 轮返回 task-002 后累计 1220 >= 1000；
  // P1-4：在派发第 2 轮非终态指令前即提前暂停并暂存 pendingResumeDirective，resume(extraTokens) 后直接下发 task-002，再报告 task-002 推进至 completed
  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_HIGH_TOKEN_LATER] [ORCH_READONLY] Late token cap check",
    cwd: ROOT,
    maxTotalTokens: 1000,
    maxPhases: 6,
    requireIndependentReview: false,
  });
  assert.equal(started.state, "awaiting_executor");

  const rep1 = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Stage 1 done, 2nd turn hits token cap before dispatch",
    evidence: ["ev-1"],
  });
  assert.equal(rep1.state, "paused");
  assert.equal(rep1.pauseReason, "budget_tokens_exhausted");
  assert.equal(rep1.currentDirective, null);
  assert.equal(rep1.currentTaskStatus, "paused_before_dispatch");
  assert.ok(rep1.budget.totalTokensUsed >= 1000);

  const resumedTok = await runtime.tools.orch_control.execute({
    orchestrationId: started.orchestrationId,
    action: "resume",
    extraTokens: 2000,
  });
  assert.equal(resumedTok.state, "awaiting_executor");
  assert.equal(resumedTok.currentDirective.taskId, "task-002");

  const rep2 = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-002",
    revision: 1,
    status: "done",
    summary: "Stage 2 done after token expansion",
    evidence: ["ev-2"],
  });
  assert.equal(rep2.state, "completed");

  // 另外验证 awaiting_executor 上 takeover -> currentTaskStatus='taken_over'
  const startedTake = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Takeover status check",
    cwd: ROOT,
  });
  const take = await runtime.tools.orch_control.execute({
    orchestrationId: startedTake.orchestrationId,
    action: "takeover",
    reason: "Manual takeover test",
  });
  assert.equal(take.state, "taken_over");
  assert.equal(take.currentTaskStatus, "taken_over");
});
