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
  assert.equal(diskReplay.budget.phasesUsed, 2);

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

  // 2. maxTaskRetries=0 -> partial 报告立即触发 budget_task_retries_exhausted
  const retryCap = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] maxTaskRetries cap check",
    cwd: ROOT,
    maxTaskRetries: 0,
  });
  const pausedByRetry = await runtime.tools.orch_report.execute({
    orchestrationId: retryCap.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "partial",
    summary: "Partial output triggers retry budget exhaustion",
    evidence: ["partial evidence"],
  });
  assert.equal(pausedByRetry.state, "paused");
  assert.equal(pausedByRetry.pauseReason, "budget_task_retries_exhausted");
  assert.equal(pausedByRetry.sessionActive, false);

  // 3. maxTotalTokens=1000 阈值独立触发 budget_tokens_exhausted
  const tokCap = await runtime.tools.orch_start.execute({
    goal: "[ORCH_HIGH_TOKEN] [ORCH_READONLY] maxTotalTokens cap check",
    cwd: ROOT,
    maxTotalTokens: 1000,
    maxPhases: 8,
  });
  const tokPhase2 = await runtime.tools.orch_report.execute({
    orchestrationId: tokCap.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Phase 1 (1100 >= 1000)",
    evidence: ["ok"],
  });
  assert.equal(tokPhase2.state, "paused");
  assert.equal(tokPhase2.pauseReason, "budget_tokens_exhausted");
  assert.ok(tokPhase2.budget.totalTokensUsed >= 1000);
  assert.equal(tokPhase2.sessionActive, false);

  // 3b. maxDurationMs=5000 独立触发 budget_duration_exhausted
  const durCap = await runtime.tools.orch_start.execute({
    goal: "[ORCH_SLOW_DURATION] [ORCH_READONLY] maxDurationMs cap check",
    cwd: ROOT,
    maxDurationMs: 5_000,
    maxPhases: 8,
  });
  const durPaused = await runtime.tools.orch_report.execute({
    orchestrationId: durCap.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Exceeded 5000ms wall-clock budget",
    evidence: ["ok"],
  });
  assert.equal(durPaused.state, "paused");
  assert.equal(durPaused.pauseReason, "budget_duration_exhausted");
  assert.equal(durPaused.sessionActive, false);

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
