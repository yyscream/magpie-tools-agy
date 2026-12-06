import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pruneOldLogs } from "../lib/output.mjs";
import { createAgyRuntime } from "../lib/plugin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MOCK_AGY = path.join(__dirname, "mock-agy.mjs");

function makeRuntime(extraOptions = {}) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-hard-"));
  const runtime = createAgyRuntime(
    { directory: ROOT },
    { agyBin: MOCK_AGY, logDir, ...extraOptions },
    {}
  );
  return { runtime, logDir };
}

test("P0：超大 prompt（>40KB，突破 Windows 32KB argv 上限）、短横线开头 prompt 与大 jsonSchema 自动安全传输并清理临时文件", async (t) => {
  const { runtime, logDir } = makeRuntime({ maxOutputChars: 100_000 });
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 45KB 大 prompt 自动走 stdin，完全规避 Windows ENAMETOOLONG
  const hugePrompt = `DIFF_START_${"Z".repeat(45_000)}_DIFF_END`;
  const bigRes = await runtime.tools.run.execute({ prompt: hugePrompt });
  assert.equal(bigRes.status, "SUCCESS");
  const echoedBig = JSON.parse(bigRes.response);
  assert.equal(echoedBig.promptSource, "stdin");
  assert.equal(echoedBig.promptLength, hugePrompt.length);

  // 2. 以 `-` 开头的 prompt（如 unified diff）自动走 stdin，防止被 CLI 当成 flag
  const dashPrompt = "--- a/file.js\n+++ b/file.js\n@@ -1 +1 @@\n-old\n+new";
  const dashRes = await runtime.tools.run.execute({ prompt: dashPrompt });
  assert.equal(dashRes.status, "SUCCESS");
  const echoedDash = JSON.parse(dashRes.response);
  assert.equal(echoedDash.promptSource, "stdin");
  assert.equal(echoedDash.prompt, dashPrompt);

  // 3. 大型 --json-schema（>4KB）自动落临时文件传路径并在执行结束后清理
  const largeProps = {};
  for (let i = 0; i < 120; i += 1) {
    largeProps[`field_${i}`] = {
      type: "string",
      description: `Detailed description for structured schema field number ${i}`,
    };
  }
  const largeSchema = { type: "object", properties: largeProps };
  assert.ok(JSON.stringify(largeSchema).length > 4_000);

  const schemaRes = await runtime.tools.run.execute({
    prompt: "use large schema",
    jsonSchema: largeSchema,
  });
  assert.equal(schemaRes.status, "SUCCESS");
  assert.equal(schemaRes.structuredOutput.ok, true);

  // 确认临时 schema 文件已自动删除，不留垃圾文件
  const remainingSchemaFiles = fs.readdirSync(logDir).filter((f) => f.startsWith("agy-schema-"));
  assert.equal(remainingSchemaFiles.length, 0);

  // 4. 后台任务 job_start 也支持超大 prompt 走 stdin
  const bigJob = await runtime.tools.job_start.execute({ prompt: hugePrompt });
  let donePoll = null;
  let sinceEvent = 0;
  for (let i = 0; i < 20; i += 1) {
    const p = await runtime.tools.job_poll.execute({ jobId: bigJob.jobId, waitMs: 500, sinceEvent });
    sinceEvent = p.progress.latestEventSeq;
    if (p.done) {
      donePoll = p;
      break;
    }
  }
  assert.ok(donePoll && donePoll.status === "SUCCESS");
  assert.ok(donePoll.result.response.includes("DIFF_END"));
});

test("P0：review 本地验证状态语义（passed / partial / failed，绝不返回笼统 verifiedLocally: true）", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 全部适用检查通过 -> status: "passed"
  const passedRes = await runtime.tools.review.execute({
    goal: "Run [VALID_LOCAL_REVIEW] on real file",
    files: ["package.json"],
    cwd: ROOT,
  });
  assert.equal(passedRes.localVerification.verifiedLocally, undefined);
  assert.equal(passedRes.localVerification.status, "passed");
  assert.equal(passedRes.localVerification.checksPerformed, true);
  assert.equal(passedRes.localVerification.countsVerified, true);
  assert.equal(passedRes.localVerification.pathsVerified, true);
  assert.deepEqual(passedRes.localVerification.verificationScope, ["counts", "paths"]);

  // 2. 合成 diff 无本地文件，但 counts 一致 -> status: "partial", pathsVerified: false, verificationScope: ["counts"]
  const partialRes = await runtime.tools.review.execute({
    goal: "Review synthetic diff",
    diff: "--- a/src/run.js\n+++ b/src/run.js\n+spawn(cmd, args, { shell: true })",
    cwd: ROOT,
  });
  assert.equal(partialRes.localVerification.status, "partial");
  assert.equal(partialRes.localVerification.checksPerformed, true);
  assert.equal(partialRes.localVerification.countsVerified, true);
  assert.equal(partialRes.localVerification.pathsVerified, false);
  assert.equal(partialRes.localVerification.diffOnlyWithoutLocalFiles, true);
  assert.deepEqual(partialRes.localVerification.verificationScope, ["counts"]);
  assert.deepEqual(partialRes.localVerification.unverifiedScopes, ["paths"]);

  // 3. counts 不一致且有缺失文件/越界行号 -> status: "failed"
  const failedRes = await runtime.tools.review.execute({
    goal: "Trigger [HALLUCINATED_REVIEW] verification checks",
    cwd: ROOT,
  });
  assert.equal(failedRes.status, "SUCCESS");
  const lv = failedRes.localVerification;
  assert.equal(lv.verifiedLocally, undefined);
  assert.equal(lv.status, "failed");
  assert.equal(lv.checksPerformed, true);
  assert.equal(lv.countsVerified, false);
  assert.equal(lv.pathsVerified, false);
  assert.deepEqual(lv.reportedCounts, { p0: 5, p1: 0, p2: 0 });
  assert.deepEqual(lv.actualCounts, { p0: 1, p1: 1, p2: 1 });
  assert.equal(lv.existingFilesCount, 2);
  assert.equal(lv.missingFilesCount, 1);
  assert.equal(lv.outOfRangeLinesCount, 1);
  assert.ok(lv.consistencyWarnings.length >= 3);

  // 核验逐条 findingChecks
  assert.equal(lv.findingChecks[0].fileExists, true);
  assert.equal(lv.findingChecks[0].lineInRange, true);
  assert.equal(lv.findingChecks[0].lineCheck, "valid");

  assert.equal(lv.findingChecks[1].fileExists, true);
  assert.equal(lv.findingChecks[1].lineInRange, false);
  assert.equal(lv.findingChecks[1].lineCheck, "out_of_range");

  assert.equal(lv.findingChecks[2].fileExists, false);
  assert.equal(lv.findingChecks[2].lineInRange, false);
  assert.equal(lv.findingChecks[2].lineCheck, "file_missing");
});

test("P1：日志目录自动轮转仅清理本插件过期/超量日志，不误删无关文件", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-prune-"));
  try {
    const oldLog = path.join(dir, "agy-run-old.txt");
    const freshLog1 = path.join(dir, "agy-run-new1.txt");
    const freshLog2 = path.join(dir, "agy-run-new2.txt");
    const userFile = path.join(dir, "keep-user-notes.txt");

    fs.writeFileSync(oldLog, "old", "utf8");
    fs.writeFileSync(freshLog1, "new1", "utf8");
    fs.writeFileSync(freshLog2, "new2", "utf8");
    fs.writeFileSync(userFile, "user", "utf8");

    const now = Date.now();
    const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldLog, tenDaysAgo, tenDaysAgo);
    fs.utimesSync(userFile, tenDaysAgo, tenDaysAgo);

    const t1 = new Date(now - 2_000);
    const t2 = new Date(now - 1_000);
    fs.utimesSync(freshLog1, t1, t1);
    fs.utimesSync(freshLog2, t2, t2);

    const result = pruneOldLogs(dir, {
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
      maxFiles: 1,
      force: true,
      nowMs: now,
    });

    assert.equal(result.removed, 2);
    assert.equal(fs.existsSync(oldLog), false);
    assert.equal(fs.existsSync(freshLog1), false);
    assert.equal(fs.existsSync(freshLog2), true);
    assert.equal(fs.existsSync(userFile), true, "must never delete non-plugin files");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("v5 §3.4 & v6 §4：结构化结果门禁区分权限自动拒绝（不重试）与临时空/Schema无效（有界1次重试），并支持显式降级", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 权限自动拒绝默认绝不无效重试：直接返回 COMMAND_PERMISSION_AUTO_DENIED + retryable=false + retryAttempt=0
  const permDeniedPlan = await runtime.tools.plan.execute({
    task: "[EMPTY_PERM_DENIED_ONCE] Design cache invalidation",
    cwd: ROOT,
    label: "plan-perm-no-retry",
    correlationId: "v6-4-perm-1",
  });
  assert.equal(permDeniedPlan.status, "ERROR");
  assert.equal(permDeniedPlan.errorCode, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.equal(permDeniedPlan.retryable, false);
  assert.equal(permDeniedPlan.permissionDenied, true);
  assert.equal(permDeniedPlan.deniedPermission, "command");
  assert.equal(permDeniedPlan.retryAttempt, 0);
  assert.ok(permDeniedPlan.runId && permDeniedPlan.runId.startsWith("run_"));
  assert.match(permDeniedPlan.recommendedAction, /allowDegradedOnPermissionDenied|job_start/i);
  assert.equal(permDeniedPlan.effective.sandbox, true);
  assert.equal(permDeniedPlan.effective.dangerouslySkipPermissions, false);

  // 2. 显式 opt-in allowDegradedOnPermissionDenied=true 时允许单次无工具降级并明确标注 degraded=true
  const planDegraded = await runtime.tools.plan.execute({
    task: "[EMPTY_PERM_DENIED_ONCE] Design cache invalidation with explicit fallback",
    cwd: ROOT,
    allowDegradedOnPermissionDenied: true,
    label: "plan-degraded-ok",
    correlationId: "v6-4-degraded-1",
  });
  assert.equal(planDegraded.status, "SUCCESS");
  assert.equal(planDegraded.degraded, true);
  assert.equal(planDegraded.degradedReason, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.equal(planDegraded.retryAttempt, 1);
  assert.equal(planDegraded.recoveredFrom, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.equal(planDegraded.firstFailure.errorCode, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.ok(Array.isArray(planDegraded.limitations) && planDegraded.limitations.length >= 1);
  assert.ok(planDegraded.structuredOutput && Array.isArray(planDegraded.structuredOutput.steps));

  // 3. 即使显式允许降级，若再次仍无有效输出 -> 绝不返回 SUCCESS，必须返回 ERROR
  const planAlwaysDenied = await runtime.tools.plan.execute({
    task: "[EMPTY_PERM_DENIED_ALWAYS] Cannot bypass headless command denial",
    cwd: ROOT,
    allowDegradedOnPermissionDenied: true,
    label: "plan-still-empty",
    correlationId: "v5-34-2",
  });
  assert.equal(planAlwaysDenied.status, "ERROR");
  assert.equal(planAlwaysDenied.errorCode, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.equal(planAlwaysDenied.retryable, false);
  assert.equal(planAlwaysDenied.retryAttempt, 1);
  assert.equal(planAlwaysDenied.rawExitCode, 0);
  assert.equal(planAlwaysDenied.structuredOutput, undefined);
  assert.equal(planAlwaysDenied.label, "plan-still-empty");
  assert.equal(planAlwaysDenied.correlationId, "v5-34-2");
  assert.match(planAlwaysDenied.stderrSummary, /auto-denied/i);

  // 4. 非权限类临时性空输出 / Schema 无效允许安全重试 1 次并恢复
  const transientRecovered = await runtime.tools.plan.execute({
    task: "[TRANSIENT_EMPTY_ONCE] Recover transient empty output",
    cwd: ROOT,
  });
  assert.equal(transientRecovered.status, "SUCCESS");
  assert.equal(transientRecovered.retryAttempt, 1);
  assert.equal(transientRecovered.recoveredFrom, "STRUCTURED_OUTPUT_MISSING");
  assert.equal(transientRecovered.degraded, undefined);

  const schemaRecovered = await runtime.tools.run.execute({
    prompt: "[INVALID_SCHEMA_ONCE] return valid json",
    jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
  });
  assert.equal(schemaRecovered.status, "SUCCESS");
  assert.equal(schemaRecovered.retryAttempt, 1);
  assert.equal(schemaRecovered.recoveredFrom, "STRUCTURED_OUTPUT_INVALID");
  assert.equal(schemaRecovered.structuredOutput.ok, true);

  // 5. review 遇到权限自动拒绝同样不作无效重试且 localVerification 为 null
  const reviewFailed = await runtime.tools.review.execute({
    goal: "[EMPTY_PERM_DENIED_ALWAYS] Empty review test",
    cwd: ROOT,
  });
  assert.equal(reviewFailed.status, "ERROR");
  assert.equal(reviewFailed.errorCode, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.equal(reviewFailed.retryable, false);
  assert.equal(reviewFailed.retryAttempt, 0);
  assert.equal(reviewFailed.localVerification, null);

  // 6. 带 jsonSchema 的后台 job 在权限自动拒绝且无 structuredOutput 时终态为 ERROR + retryable=false
  const badJob = await runtime.tools.job_start.execute({
    prompt: "[EMPTY_PERM_DENIED_ALWAYS] background structured task",
    jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
  });
  let jobDone = null;
  let sinceEvent = 0;
  for (let i = 0; i < 20; i += 1) {
    const p = await runtime.tools.job_poll.execute({ jobId: badJob.jobId, waitMs: 500, sinceEvent });
    sinceEvent = p.progress.latestEventSeq;
    if (p.done) {
      jobDone = p;
      break;
    }
  }
  assert.ok(jobDone);
  assert.equal(jobDone.status, "ERROR");
  assert.equal(jobDone.result.errorCode, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.equal(jobDone.result.retryable, false);
  assert.equal(jobDone.result.rawExitCode, 0);
});

test("v6 §4 P1：统一时间预算（剩余预算不足跳过重试、预算耗尽主动中止）与 runId/correlationId 事后反查", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 先通过一次轻量 status 预热 30s modelResolver 缓存，避免 CI 冷启动耗时波动
  await runtime.tools.status.execute({ cwd: ROOT });

  // 1. 首轮耗时 ~3200ms+，syncBudgetMs=4500ms 时 minRetryReserveMs=1575ms，期望区间 [2925ms, 4500ms) 宽裕留白防 CI 抖动
  const skippedRetry = await runtime.tools.plan.execute({
    task: "[SLOW_TRANSIENT_EMPTY] Do not risk outer timeout on retry",
    cwd: ROOT,
    syncBudgetMs: 4500,
    correlationId: "v6-budget-skip",
  });
  assert.equal(skippedRetry.status, "ERROR");
  assert.equal(skippedRetry.errorCode, "STRUCTURED_OUTPUT_MISSING");
  assert.equal(skippedRetry.retryAttempt, 0);
  assert.equal(skippedRetry.retryable, false);
  assert.equal(skippedRetry.retrySkippedReason, "insufficient_sync_budget");
  assert.ok(skippedRetry.runId);

  // 2. syncBudgetMs 超时主动中止并返回结构化 SYNC_BUDGET_EXCEEDED，不遗留活跃槽位
  const timedOut = await runtime.tools.plan.execute({
    task: "[SLOW_SYNC_TIMEOUT] Very slow planning",
    cwd: ROOT,
    syncBudgetMs: 600,
    label: "slow-plan-budget",
    correlationId: "v6-budget-timeout",
  });
  assert.equal(timedOut.status, "ERROR");
  assert.equal(timedOut.errorCode, "SYNC_BUDGET_EXCEEDED");
  assert.equal(timedOut.retryable, false);
  assert.equal(timedOut.budgetExceeded, true);
  assert.equal(timedOut.syncBudgetMs, 600);
  assert.ok(timedOut.runId && timedOut.runId.startsWith("run_"));
  assert.match(timedOut.recommendedAction, /status|job_start|orch_start/i);

  // 3. 通过 status({ runId }) 和 status({ correlationId }) 反查终态，并确认零残留活跃任务
  const byRunId = await runtime.tools.status.execute({ runId: timedOut.runId });
  assert.equal(byRunId.concurrency.active, 0);
  assert.equal(byRunId.concurrency.accountingInvariantOk, true);
  assert.equal(byRunId.recentRuns.activeCount, 0);
  assert.equal(byRunId.recentRuns.runs.length, 1);
  assert.equal(byRunId.recentRuns.runs[0].runId, timedOut.runId);
  assert.equal(byRunId.recentRuns.runs[0].errorCode, "SYNC_BUDGET_EXCEEDED");
  assert.equal(byRunId.recentRuns.runs[0].correlationId, "v6-budget-timeout");

  const byCorr = await runtime.tools.status.execute({ correlationId: "v6-budget-skip" });
  assert.equal(byCorr.recentRuns.runs.length, 1);
  assert.equal(byCorr.recentRuns.runs[0].runId, skippedRetry.runId);
});

test("v6 §6 P2：兼容性固定回归（默认不重复返回 schema/raw、模型元数据追踪、secondOpinionNotice、安全默认）", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const planRes = await runtime.tools.plan.execute({
    task: "Compatibility check plan",
    cwd: ROOT,
    label: "compat-plan",
    correlationId: "v6-compat-1",
  });
  assert.equal(planRes.status, "SUCCESS");
  assert.equal(planRes.jsonSchema, undefined, "must omit full jsonSchema by default");
  assert.ok(!planRes.response.includes('"filesToTouch"'), "response must not duplicate full structuredOutput JSON");
  assert.equal(planRes.effective.sandbox, true);
  assert.equal(planRes.effective.dangerouslySkipPermissions, false);
  assert.ok(planRes.resolvedModel);
  assert.ok(planRes.resolvedEffort);
  assert.equal(planRes.label, "compat-plan");
  assert.equal(planRes.correlationId, "v6-compat-1");

  const revRes = await runtime.tools.review.execute({
    goal: "[VALID_LOCAL_REVIEW] Compatibility check review",
    files: ["package.json"],
    cwd: ROOT,
  });
  assert.equal(revRes.status, "SUCCESS");
  assert.equal(revRes.jsonSchema, undefined);
  assert.equal(revRes.verificationRequired, true);
  assert.match(revRes.secondOpinionNotice, /MUST independently verify/i);
});

test("v5 §4.3 P1：同一不存在新文件 diff 下，零 finding / 单 P0 / 混合 finding 的本地验证语义完全一致", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const missingFileDiff = [
    "diff --git a/ghost/new-file.mjs b/ghost/new-file.mjs",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/ghost/new-file.mjs",
    "@@ -0,0 +1,2 @@",
    "+export const a = 1;",
  ].join("\n");

  // 用例 1：零 finding（overallVerdict=approve，但 diff 文件本地不存在，绝不能返回 status=passed / pathsVerified=true）
  const zeroFinding = await runtime.tools.review.execute({
    goal: "[ZERO_FINDING_REVIEW] Review synthetic new-file diff",
    diff: missingFileDiff,
    cwd: ROOT,
  });
  assert.equal(zeroFinding.status, "SUCCESS");
  assert.equal(zeroFinding.structuredOutput.overallVerdict, "approve");
  assert.equal(zeroFinding.localVerification.status, "partial");
  assert.equal(zeroFinding.localVerification.countsVerified, true);
  assert.equal(zeroFinding.localVerification.pathsVerified, false);
  assert.equal(zeroFinding.localVerification.pathVerificationState, "unverified");
  assert.equal(zeroFinding.localVerification.findingFilesChecked, 0);
  assert.equal(zeroFinding.localVerification.findingPathsVerified, null);
  assert.equal(zeroFinding.localVerification.diffFilesCount, 1);
  assert.equal(zeroFinding.localVerification.diffExistingFilesCount, 0);
  assert.equal(zeroFinding.localVerification.diffMissingFilesCount, 1);
  assert.equal(zeroFinding.localVerification.diffPathsVerified, false);
  assert.equal(zeroFinding.localVerification.diffOnlyWithoutLocalFiles, true);
  assert.deepEqual(zeroFinding.localVerification.verificationScope, ["counts"]);
  assert.deepEqual(zeroFinding.localVerification.unverifiedScopes, ["paths"]);

  // 用例 2：单 P0 finding 引用同一缺失 diff 文件
  const singleFinding = await runtime.tools.review.execute({
    goal: "Review synthetic new-file diff with findings",
    diff: missingFileDiff,
    cwd: ROOT,
  });
  assert.equal(singleFinding.localVerification.status, "partial");
  assert.equal(singleFinding.localVerification.diffFilesCount, 1);
  assert.equal(singleFinding.localVerification.diffExistingFilesCount, 0);
  assert.equal(singleFinding.localVerification.diffMissingFilesCount, 1);
  assert.equal(singleFinding.localVerification.diffOnlyWithoutLocalFiles, true);
  assert.equal(singleFinding.localVerification.pathsVerified, false);

  // 用例 3：多个混合 finding（既有真实文件 package.json 又有缺失文件 ghost/new-file.mjs）
  const mixedFinding = await runtime.tools.review.execute({
    goal: "[MIXED_FINDING_REVIEW] Mixed finding paths check",
    diff: missingFileDiff,
    cwd: ROOT,
  });
  assert.equal(mixedFinding.localVerification.status, "partial");
  assert.equal(mixedFinding.localVerification.diffFilesCount, 1);
  assert.equal(mixedFinding.localVerification.diffExistingFilesCount, 0);
  assert.equal(mixedFinding.localVerification.diffMissingFilesCount, 1);
  // 三种情况下 diffOnlyWithoutLocalFiles 必须完全一致（均为 true），不因 findings 含真实文件而改变
  assert.equal(mixedFinding.localVerification.diffOnlyWithoutLocalFiles, true);
  assert.equal(mixedFinding.localVerification.findingPathsVerified, false);
  assert.equal(mixedFinding.localVerification.existingFilesCount, 1);
  assert.equal(mixedFinding.localVerification.missingFilesCount, 1);
});

test("v5 §7 P2：并发统计恒等式（totalStarted === active + totalCompleted + totalFailed + totalCanceled）与分项口径", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1 次 run 成功
  await runtime.tools.run.execute({ prompt: "count run" });
  // 1 次 run 失败（[FAIL] 在 runAgyCommand 正常返回 exitCode=1，不抛错，属于 completed；制造一个 throws 的 AbortError）
  const ac = new AbortController();
  ac.abort(new Error("user aborted"));
  await assert.rejects(() => runtime.tools.run.execute({ prompt: "aborted" }, { abort: ac.signal }));

  // 1 次 session_open + 1 轮 session_send + close
  const ses = await runtime.tools.session_open.execute({ initialPrompt: "hi" });
  await runtime.tools.session_close.execute({ sessionId: ses.sessionId });

  // 1 次 job 成功 + 1 次 job 取消
  const j1 = await runtime.tools.job_start.execute({ prompt: "count job ok" });
  let j1Since = 0;
  for (let i = 0; i < 20; i += 1) {
    const p = await runtime.tools.job_poll.execute({ jobId: j1.jobId, waitMs: 300, sinceEvent: j1Since });
    j1Since = p.progress.latestEventSeq;
    if (p.done) break;
  }
  const j2 = await runtime.tools.job_start.execute({ prompt: "[VERY_SLOW] cancel me" });
  await runtime.tools.job_poll.execute({ jobId: j2.jobId, waitMs: 800, sinceEvent: 0 });
  await runtime.tools.job_cancel.execute({ jobId: j2.jobId });

  // 等待取消任务清理完毕
  await runtime.jobManager.cancelAll();

  const st = await runtime.tools.status.execute({});
  const c = st.concurrency;
  assert.equal(c.active, 0);
  assert.equal(c.queued, 0);
  assert.equal(c.accountingInvariantOk, true);
  assert.equal(c.totalStarted, c.active + c.totalCompleted + c.totalFailed + c.totalCanceled);
  assert.equal(c.byKind.run.completed, 1);
  assert.equal(c.byKind.session.completed, 1);
  assert.equal(c.byKind.job.completed, 1);
  assert.equal(c.byKind.job.canceled, 1);
});
