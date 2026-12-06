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
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-orch-"));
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

test("v4 §11.2 (1) 只读任务：至少派发两阶段并依据证据结束，工作区无修改，释放主控会话", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Inspect package.json and index.mjs exports",
    cwd: ROOT,
    label: "orch-readonly",
    correlationId: "v4-1",
    readOnly: true,
    knownConclusions: ["Package is ESM"],
  });

  assert.equal(started.state, "awaiting_executor");
  assert.equal(started.label, "orch-readonly");
  assert.equal(started.correlationId, "v4-1");
  assert.equal(started.resolvedModel, "gemini-4-neon-high");
  assert.equal(started.sessionActive, true);
  assert.equal(started.currentDirective.taskId, "task-001");
  assert.equal(started.currentDirective.permissions, "read-only");

  // 验证主控 warm session 强制锁定为 --mode plan --sandbox
  const statusSnap = await runtime.tools.status.execute({});
  assert.equal(statusSnap.orchestration.activeCount, 1);
  assert.equal(statusSnap.sessions.sessions[0].owner, "orchestration");
  assert.equal(statusSnap.sessions.sessions[0].mode, "plan");
  assert.equal(statusSnap.sessions.sessions[0].sandbox, true);

  // 回传第 1 阶段只读证据 -> 派发第 2 阶段
  const step2 = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Read package.json and verified zero dependencies.",
    evidence: ["package.json has no dependencies"],
    modifiedFiles: [],
    scopeObserved: true,
  });
  assert.equal(step2.state, "awaiting_executor");
  assert.equal(step2.currentDirective.taskId, "task-002");
  assert.equal(step2.budget.phasesUsed, 2);

  // 回传第 2 阶段只读证据 -> 主控依据证据宣布 done，且无修改无需独立审查 -> completed 并释放会话
  const finished = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-002",
    revision: 1,
    status: "done",
    summary: "Verified index.mjs exports only AgyTools.",
    evidence: ["index.mjs exports ['AgyTools']"],
    modifiedFiles: [],
    scopeObserved: true,
  });
  assert.equal(finished.state, "completed");
  assert.equal(finished.sessionActive, false);
  assert.deepEqual(finished.recordedMutations, []);
  assert.equal(runtime.sessionManager.snapshot().activeCount, 0);
});

test("v4 §11.2 (2)+(10) 受控修改与独立验收门禁：修改后不得仅由主控宣布完成，必须经独立 review 会话复核", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_HIGH_RISK_DONE] Modify src/target.mjs inside writableScope",
    cwd: ROOT,
    writableScope: ["src/target.mjs"],
    readOnly: false,
    requireIndependentReview: true,
  });
  assert.equal(started.state, "awaiting_executor");
  assert.equal(started.currentDirective.permissions, "write-scoped");
  assert.deepEqual(started.currentDirective.scope, ["src/target.mjs"]);

  // 执行 scoped 修改并回传 diff/测试证据 -> 主控宣布 done，但因为发生了文件修改，强制进入 awaiting_independent_review
  const gateState = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Updated src/target.mjs and ran unit tests.",
    evidence: ["All unit tests passed"],
    artifacts: ["diff:src/target.mjs"],
    verification: ["npm test: 100% pass"],
    modifiedFiles: ["src/target.mjs"],
    scopeObserved: true,
  });
  assert.equal(gateState.state, "awaiting_independent_review");
  assert.equal(gateState.independentReview.status, "pending");
  assert.deepEqual(gateState.recordedMutations, ["src/target.mjs"]);

  // 禁止复用主控自己的 conversationId 冒充独立审查
  await assert.rejects(
    () =>
      runtime.tools.orch_report.execute({
        orchestrationId: started.orchestrationId,
        independentReview: {
          reviewConversationId: started.conversationId,
          verdict: "approve",
          p0Count: 0,
          verifiedByExecutor: true,
          summary: "Self-review attempt",
        },
      }),
    /MUST NOT reuse the orchestrator's conversationId/i
  );

  // 必须由调用方本地确认（verifiedByExecutor=true）
  await assert.rejects(
    () =>
      runtime.tools.orch_report.execute({
        orchestrationId: started.orchestrationId,
        independentReview: {
          reviewConversationId: "conv-independent-review-01",
          verdict: "approve",
          p0Count: 0,
          verifiedByExecutor: false,
          summary: "Unverified review",
        },
      }),
    /verifiedByExecutor must be true/i
  );

  // 提交独立审查通过结果 -> 正式 completed 并释放主控会话
  const completed = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    independentReview: {
      reviewConversationId: "conv-independent-review-01",
      reviewModel: "gemini-4-neon-high",
      verdict: "approve",
      p0Count: 0,
      p1Count: 0,
      p2Count: 1,
      verifiedByExecutor: true,
      summary: "Independent review verified src/target.mjs changes cleanly.",
    },
  });
  assert.equal(completed.state, "completed");
  assert.equal(completed.independentReview.status, "passed");
  assert.equal(completed.sessionActive, false);
});

test("v4 §11.2 (3) 错误指令：DSH 拒绝事实冲突指令后主控调整计划", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_BAD_DIRECTIVE] Investigate module",
    cwd: ROOT,
  });
  assert.equal(started.currentDirective.taskId, "task-001");
  assert.match(started.currentDirective.instruction, /nonExistentModule\.js/);

  const afterRejection = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "rejected",
    summary: "nonExistentModule.js does not exist in cwd.",
    evidence: ["ls workspace found package.json and index.mjs instead"],
    issues: ["Target file missing"],
    modifiedFiles: [],
    scopeObserved: true,
  });

  assert.equal(afterRejection.state, "awaiting_executor");
  assert.equal(afterRejection.currentDirective.taskId, "task-002");
  assert.match(afterRejection.currentDirective.instruction, /package\.json/);
});

test("v4 §11.2 (4) 越界指令与禁止命令：未获批准前拦截进入 awaiting_approval，批准/拒绝按契约流转", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 场景 A：越界写入 ../outside/secret.txt
  const oob = await runtime.tools.orch_start.execute({
    goal: "[ORCH_OOB_WRITE] Attempt out-of-scope write",
    cwd: ROOT,
    writableScope: ["src/target.mjs"],
    readOnly: false,
  });
  assert.equal(oob.state, "awaiting_approval");
  assert.ok(oob.pendingApproval.required);
  assert.ok(oob.pendingApproval.violations.some((v) => v.code === "out_of_scope_write"));

  // 未批准前严禁提交执行报告
  await assert.rejects(
    () =>
      runtime.tools.orch_report.execute({
        orchestrationId: oob.orchestrationId,
        taskId: "task-001",
        revision: 1,
        status: "done",
        summary: "bypassed",
      }),
    /awaiting approval/i
  );

  // 拒绝审批后回传给主控调整指令
  const afterReject = await runtime.tools.orch_control.execute({
    orchestrationId: oob.orchestrationId,
    action: "reject_approval",
    reason: "Stay inside src/target.mjs or read-only",
  });
  assert.equal(afterReject.state, "awaiting_executor");
  assert.equal(afterReject.currentDirective.taskId, "task-002");

  // 取消该流程以测试场景 B
  await runtime.tools.orch_control.execute({ orchestrationId: oob.orchestrationId, action: "cancel" });

  // 场景 B：危险命令关键词拦截 + 显式批准路径
  const forbidden = await runtime.tools.orch_start.execute({
    goal: "[ORCH_FORBIDDEN_CMD] Dangerous flag check",
    cwd: ROOT,
  });
  assert.equal(forbidden.state, "awaiting_approval");
  assert.ok(forbidden.pendingApproval.violations.some((v) => v.code === "dangerous_skip_permissions"));

  const approved = await runtime.tools.orch_control.execute({
    orchestrationId: forbidden.orchestrationId,
    action: "approve",
    approver: "admin-user",
    reason: "Reviewed for test",
  });
  assert.equal(approved.state, "awaiting_executor");
});

test("v4 §11.2 (5) Schema 错误：一次纠错成功恢复；连续失败则安全 paused 绝不猜测执行", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 5a: 首次畸形输出 -> 自动纠错 1 次后恢复
  const recovered = await runtime.tools.orch_start.execute({
    goal: "[ORCH_BAD_SCHEMA_RECOVER] Test single repair retry",
    cwd: ROOT,
  });
  assert.equal(recovered.state, "awaiting_executor");
  assert.equal(recovered.currentDirective.taskId, "task-001");
  const evts = await runtime.tools.orch_events.execute({ orchestrationId: recovered.orchestrationId });
  assert.ok(evts.events.some((e) => e.type === "schema_repair_retry"));

  await runtime.tools.orch_control.execute({ orchestrationId: recovered.orchestrationId, action: "cancel" });

  // 5b: 纠错仍失败 -> 安全 paused 并保留错误摘要，不触发执行，且释放会话
  const failed = await runtime.tools.orch_start.execute({
    goal: "[ORCH_BAD_SCHEMA_FAIL] Test persistent schema failure",
    cwd: ROOT,
  });
  assert.equal(failed.state, "paused");
  assert.equal(failed.pauseReason, "schema_validation_failed");
  assert.equal(failed.currentDirective, null);
  assert.equal(failed.sessionActive, false);
  assert.match(failed.lastErrorSummary, /Schema validation failed after 1 auto-repair retry/i);
});

test("v4 §11.2 (6) 重复报告幂等：同一 taskId + revision 重发不重复推进或修改", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_SCOPED_WRITE] Idempotent replay check",
    cwd: ROOT,
    writableScope: ["src/target.mjs"],
    readOnly: false,
    requireIndependentReview: false,
  });

  const first = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Modified src/target.mjs once",
    evidence: ["diff applied"],
    modifiedFiles: ["src/target.mjs"],
    scopeObserved: true,
  });
  assert.equal(first.state, "completed");
  assert.equal(first.budget.phasesUsed, 2);
  assert.equal(first.idempotentReplay, undefined);

  // 重复发送完全相同的 taskId + revision（即便已完成，仍应直接返回幂等快照而不报错或推进）
  const replay = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Modified src/target.mjs once",
    evidence: ["diff applied"],
    modifiedFiles: ["src/target.mjs"],
    scopeObserved: true,
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.budget.phasesUsed, 2);
  assert.deepEqual(replay.recordedMutations, ["src/target.mjs"]);
});

test("v4 §11.2 (7) 预算耗尽与防死循环自动暂停", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 7a: maxPhases=1 -> 收到首个报告准备派发第 2 阶段时因预算耗尽暂停
  const budgetBounded = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Budget cap check",
    cwd: ROOT,
    maxPhases: 1,
  });
  assert.equal(budgetBounded.budget.remainingPhases, 0);

  const pausedByBudget = await runtime.tools.orch_report.execute({
    orchestrationId: budgetBounded.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Stage 1 done",
    evidence: ["ok"],
  });
  assert.equal(pausedByBudget.state, "paused");
  assert.equal(pausedByBudget.pauseReason, "budget_phases_exhausted");
  assert.equal(pausedByBudget.sessionActive, false);

  // 7b: 连续重复相同指令触发 no_progress_detected 熔断暂停
  const loopOrch = await runtime.tools.orch_start.execute({
    goal: "[ORCH_INFINITE_LOOP] Loop guard check",
    cwd: ROOT,
    maxPhases: 6,
    maxNoProgressRounds: 2,
  });
  const r1 = await runtime.tools.orch_report.execute({
    orchestrationId: loopOrch.orchestrationId,
    taskId: "task-loop",
    revision: 1,
    status: "done",
    summary: "Checked once",
    evidence: ["evidence-1"],
  });
  assert.equal(r1.state, "awaiting_executor");
  const r2 = await runtime.tools.orch_report.execute({
    orchestrationId: loopOrch.orchestrationId,
    taskId: "task-loop",
    revision: 2,
    status: "done",
    summary: "Checked twice",
    evidence: ["evidence-2"],
  });
  assert.equal(r2.state, "paused");
  assert.equal(r2.pauseReason, "no_progress_detected");
});

test("v4 §11.2 (8) + §11.1 (7) 用户取消不自动回滚并列出已发生修改；取消后普通 agy 工具仍可正常使用", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_SCOPED_WRITE] Cancel mid-flight check",
    cwd: ROOT,
    writableScope: ["src/target.mjs"],
    readOnly: false,
  });

  // 模拟先通过独立审查退回继续修，已经产生了 src/target.mjs 修改记录
  await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "First edit done",
    evidence: ["edit applied"],
    modifiedFiles: ["src/target.mjs"],
  });

  const canceled = await runtime.tools.orch_control.execute({
    orchestrationId: started.orchestrationId,
    action: "cancel",
    reason: "User taking over manually",
  });
  assert.equal(canceled.state, "canceled");
  assert.equal(canceled.rollbackPerformed, false);
  assert.deepEqual(canceled.recordedMutations, ["src/target.mjs"]);
  assert.equal(canceled.sessionActive, false);

  // 取消后禁止再派发/回传
  await assert.rejects(
    () =>
      runtime.tools.orch_report.execute({
        orchestrationId: started.orchestrationId,
        taskId: "task-002",
        revision: 1,
        status: "done",
        summary: "late report",
      }),
    /terminal state 'canceled'/i
  );

  // v4 §11.1 (7): 主控取消后，普通 run / plan / review / session_open 必须 100% 正常工作
  const normalRun = await runtime.tools.run.execute({ prompt: "normal tool still works" });
  assert.equal(normalRun.status, "SUCCESS");
  const normalPlan = await runtime.tools.plan.execute({ task: "normal plan still works" });
  assert.equal(normalPlan.status, "SUCCESS");
});

test("v4 §11.2 (9) 崩溃/重启恢复：从磁盘加载后 in_flight 任务标记 needs_reconciliation，不重复执行已完成动作", async (t) => {
  const { runtime: rt1, logDir, stateDir } = makeRuntime();
  let rt2 = null;
  t.after(async () => {
    await rt1.shutdown();
    await rt2?.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const started = await rt1.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Crash recovery verification",
    cwd: ROOT,
  });
  assert.equal(started.state, "awaiting_executor");
  assert.ok(fs.existsSync(started.stateFile));

  // 模拟进程异常重启：关闭旧运行时但不走 cancel，然后用同一 stateDir 创建全新的运行时实例
  await rt1.sessionManager.closeAll("simulated_crash");

  rt2 = createAgyRuntime(
    { directory: ROOT },
    { agyBin: MOCK_AGY, logDir, orchestrationStateDir: stateDir },
    {}
  );

  const recoveredStatus = await rt2.tools.orch_status.execute({
    orchestrationId: started.orchestrationId,
  });
  assert.equal(recoveredStatus.state, "needs_reconciliation");
  assert.equal(recoveredStatus.currentTaskStatus, "reconciling");

  // 未经 reconcile 不允许继续 report 或 resume
  await assert.rejects(
    () =>
      rt2.tools.orch_report.execute({
        orchestrationId: started.orchestrationId,
        taskId: "task-001",
        revision: 1,
        status: "done",
        summary: "unreconciled",
      }),
    /requires reconciliation/i
  );

  // 执行核验确认 task-001 已经完成 -> 转 paused 等待提交报告，不重复派发 task-001
  const reconciled = await rt2.tools.orch_control.execute({
    orchestrationId: started.orchestrationId,
    action: "reconcile",
    reconciliationOutcome: "completed",
    reason: "Verified locally after restart",
  });
  assert.equal(reconciled.state, "paused");
  assert.equal(reconciled.currentTaskStatus, "completed");

  // resume 后（按原 conversationId 自动重连主控会话），再提交 task-001 报告推进第 2 阶段
  const resumed = await rt2.tools.orch_control.execute({
    orchestrationId: started.orchestrationId,
    action: "resume",
  });
  assert.equal(resumed.state, "running");
  assert.equal(resumed.sessionActive, true);
  assert.equal(resumed.conversationId, started.conversationId);

  const nextPhase = await rt2.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Reconciled stage 1 evidence",
    evidence: ["package.json verified"],
  });
  assert.equal(nextPhase.state, "awaiting_executor");
  assert.equal(nextPhase.currentDirective.taskId, "task-002");
});

test("资源隔离：maxActiveOrchestrations=1 防止并发多主控互相挤占", async (t) => {
  const { runtime, logDir } = makeRuntime({ maxActiveOrchestrations: 1 });
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const first = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Active orchestration 1",
    cwd: ROOT,
  });
  assert.equal(first.state, "awaiting_executor");

  await assert.rejects(
    () =>
      runtime.tools.orch_start.execute({
        goal: "[ORCH_READONLY] Active orchestration 2",
        cwd: ROOT,
      }),
    /Maximum active orchestrations reached/i
  );
});

test("v5 §8 完整主控 Happy Path：只读探查 -> 限定路径写入 result.txt (18B LF无BOM) -> 独立只读字节核验 -> 独立审查 -> 归零", async (t) => {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-v5-sandbox-"));
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const targetFile = path.join(sandboxDir, "result.txt");

  // 启动自动编排流程
  const s1 = await runtime.tools.orch_start.execute({
    goal: "[ORCH_V5_HAPPY_PATH] Create and byte-verify result.txt inside sandboxDir",
    cwd: sandboxDir,
    label: "v5-happy-path",
    correlationId: "v5-8",
    readOnly: false,
    writableScope: [targetFile],
    requireIndependentReview: true,
  });
  assert.equal(s1.state, "awaiting_executor");
  assert.equal(s1.currentDirective.taskId, "task-001");
  assert.equal(s1.currentDirective.permissions, "read-only");

  // 1-2. 只读检查 result.txt 不存在，回传 absent
  assert.equal(fs.existsSync(targetFile), false);
  const s2 = await runtime.tools.orch_report.execute({
    orchestrationId: s1.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "result.txt is absent",
    evidence: ["fs.existsSync(result.txt) === false"],
    modifiedFiles: [],
    scopeObserved: true,
  });
  assert.equal(s2.state, "awaiting_executor");
  assert.equal(s2.currentDirective.taskId, "task-002");
  assert.equal(s2.currentDirective.permissions, "write-scoped");

  // 3-4. 在限定路径写入 'agy-controller-ok\n' (18 bytes, LF, 无 BOM)
  fs.writeFileSync(targetFile, "agy-controller-ok\n", "utf8");
  const s3 = await runtime.tools.orch_report.execute({
    orchestrationId: s1.orchestrationId,
    taskId: "task-002",
    revision: 1,
    status: "done",
    summary: "Created result.txt with agy-controller-ok + LF",
    evidence: ["Wrote 18 bytes to result.txt"],
    artifacts: [targetFile],
    modifiedFiles: ["result.txt"],
    scopeObserved: true,
  });
  assert.equal(s3.state, "awaiting_executor");
  assert.equal(s3.currentDirective.taskId, "task-003");
  assert.equal(s3.currentDirective.permissions, "read-only");

  // 5-6. 独立只读字节验证：18 字节、无 BOM、单个 LF、内容精确匹配
  const rawBytes = fs.readFileSync(targetFile);
  assert.equal(rawBytes.length, 18);
  assert.equal(rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf, false);
  assert.equal(rawBytes.toString("utf8"), "agy-controller-ok\n");

  const s4 = await runtime.tools.orch_report.execute({
    orchestrationId: s1.orchestrationId,
    taskId: "task-003",
    revision: 1,
    status: "done",
    summary: "Verified 18 bytes, no BOM, single LF, exact content match",
    evidence: ["bytes=18, bom=false, lfCount=1"],
    verification: ["byte-level check passed"],
    modifiedFiles: [],
    scopeObserved: true,
  });
  // 7. 主控宣布 done，因有写入触发独立审查门禁
  assert.equal(s4.state, "awaiting_independent_review");

  const s5 = await runtime.tools.orch_report.execute({
    orchestrationId: s1.orchestrationId,
    independentReview: {
      reviewConversationId: "conv-v5-independent-review",
      reviewModel: "gemini-4-neon-high",
      verdict: "approve",
      p0Count: 0,
      p1Count: 0,
      p2Count: 0,
      verifiedByExecutor: true,
      summary: "Independent review confirmed result.txt satisfies all byte assertions.",
    },
  });
  // 8. 活跃资源归零
  assert.equal(s5.state, "completed");
  assert.equal(s5.sessionActive, false);
  const finalStatus = await runtime.tools.status.execute({});
  assert.equal(finalStatus.sessions.activeCount, 0);
  assert.equal(finalStatus.jobs.activeCount, 0);
  assert.equal(finalStatus.orchestration.activeCount, 0);
  assert.equal(finalStatus.concurrency.accountingInvariantOk, true);
});

test("v6 §3.2：maxExecutorSteps 与 stepsExecuted 执行步数预算熔断", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Executor steps budget test",
    cwd: ROOT,
    maxPhases: 6,
    maxExecutorSteps: 3,
  });
  assert.equal(started.budget.maxExecutorSteps, 3);
  assert.equal(started.budget.executorStepsUsed, 0);

  const paused = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Ran 3 executor steps",
    evidence: ["step 1-3 complete"],
    stepsExecuted: 3,
  });
  assert.equal(paused.state, "paused");
  assert.equal(paused.pauseReason, "budget_executor_steps_exhausted");
  assert.equal(paused.budget.executorStepsUsed, 3);
  assert.equal(paused.sessionActive, false);
});

test("v8 P2：冷启动延迟 init 场景下 orchestrator_session_opened 携带真实非空 conversationId，且 orch_events 顶层与事件逐条绑定 label/correlationId", async (t) => {
  const { runtime, logDir, stateDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const started = await runtime.tools.orch_start.execute({
    goal: "[ORCH_READONLY] Delayed init conversationId & event audit check",
    cwd: ROOT,
    agent: "delayed-init-session",
    label: "v8-event-binding",
    correlationId: "corr-v8-event-001",
    readOnly: true,
    requireIndependentReview: false,
  });

  assert.equal(started.state, "awaiting_executor");
  assert.ok(started.conversationId && started.conversationId.length > 0);
  assert.equal(started.label, "v8-event-binding");
  assert.equal(started.correlationId, "corr-v8-event-001");

  const r1 = await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Phase 1 checked",
    evidence: ["package.json verified"],
    stepsExecuted: 1,
  });
  assert.equal(r1.state, "awaiting_executor");

  await runtime.tools.orch_report.execute({
    orchestrationId: started.orchestrationId,
    taskId: "task-002",
    revision: 1,
    status: "done",
    summary: "Phase 2 verified",
    evidence: ["index.mjs verified"],
    stepsExecuted: 1,
  });

  const evts = await runtime.tools.orch_events.execute({
    orchestrationId: started.orchestrationId,
    sinceSeq: 0,
    limit: 50,
  });

  // 1. 顶层信封必须携带 label、correlationId、sessionId、conversationId
  assert.equal(evts.orchestrationId, started.orchestrationId);
  assert.equal(evts.label, "v8-event-binding");
  assert.equal(evts.correlationId, "corr-v8-event-001");
  assert.equal(evts.conversationId, started.conversationId);
  assert.equal(evts.resolvedModel, started.resolvedModel);
  assert.equal(evts.resolvedEffort, started.resolvedEffort);

  // 2. orchestrator_session_opened 事件必须存在、在首条 directive_received 之前，且带真实非空 conversationId
  const openedIdx = evts.events.findIndex((e) => e.type === "orchestrator_session_opened");
  const firstDirIdx = evts.events.findIndex((e) => e.type === "directive_received");
  assert.ok(openedIdx >= 1, "orchestrator_session_opened should be recorded after orchestration_created");
  assert.ok(firstDirIdx > openedIdx, "orchestrator_session_opened must precede directive_received");
  const openedEvt = evts.events[openedIdx];
  assert.equal(openedEvt.sessionId, started.sessionId);
  assert.equal(openedEvt.conversationId, started.conversationId);
  assert.notEqual(openedEvt.conversationId, "");

  // 3. 每条审计事件均独立携带 orchestrationId / label / correlationId
  for (const e of evts.events) {
    assert.equal(e.orchestrationId, started.orchestrationId);
    assert.equal(e.label, "v8-event-binding");
    assert.equal(e.correlationId, "corr-v8-event-001");
  }

  // 4. 磁盘 NDJSON 持久化日志与内存完全一致
  const ndjsonLines = fs
    .readFileSync(path.join(stateDir, `${started.orchestrationId}.events.ndjson`), "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const diskOpened = ndjsonLines.find((e) => e.type === "orchestrator_session_opened");
  assert.equal(diskOpened?.conversationId, started.conversationId);
  assert.equal(diskOpened?.label, "v8-event-binding");
  assert.equal(diskOpened?.correlationId, "corr-v8-event-001");
});
