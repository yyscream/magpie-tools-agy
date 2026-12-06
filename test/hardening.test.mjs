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

test("v5 §3.4 P0：plan/review/run/job 结构化结果完整性门禁 + 一次有界安全重试，彻底杜绝空结果假成功", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. plan 首轮因命令权限被自动拒绝返回 exitCode=0 + 空输出，安全重试 1 次后恢复合法 structuredOutput
  const planRecovered = await runtime.tools.plan.execute({
    task: "[EMPTY_PERM_DENIED_ONCE] Design cache invalidation",
    cwd: ROOT,
    label: "plan-retry-ok",
    correlationId: "v5-34-1",
  });
  assert.equal(planRecovered.status, "SUCCESS");
  assert.equal(planRecovered.retryAttempt, 1);
  assert.equal(planRecovered.recoveredFrom, "STRUCTURED_OUTPUT_MISSING");
  assert.equal(planRecovered.firstFailure.rawExitCode, 0);
  assert.match(planRecovered.firstFailure.stderrSummary, /auto-denied/i);
  assert.ok(planRecovered.structuredOutput && Array.isArray(planRecovered.structuredOutput.steps));
  assert.equal(planRecovered.effective.sandbox, true);
  assert.equal(planRecovered.effective.dangerouslySkipPermissions, false);

  // 2. plan 首轮及安全重试仍返回空输出 -> 绝不返回 SUCCESS，必须返回明确 STRUCTURED_OUTPUT_MISSING 错误
  const planFailed = await runtime.tools.plan.execute({
    task: "[EMPTY_PERM_DENIED_ALWAYS] Cannot bypass headless command denial",
    cwd: ROOT,
    label: "plan-still-empty",
    correlationId: "v5-34-2",
  });
  assert.equal(planFailed.status, "ERROR");
  assert.equal(planFailed.errorCode, "STRUCTURED_OUTPUT_MISSING");
  assert.equal(planFailed.retryable, false);
  assert.equal(planFailed.retryAttempt, 1);
  assert.equal(planFailed.rawExitCode, 0);
  assert.equal(planFailed.structuredOutput, undefined);
  assert.equal(planFailed.label, "plan-still-empty");
  assert.equal(planFailed.correlationId, "v5-34-2");
  assert.match(planFailed.stderrSummary, /auto-denied/i);

  // 3. review 遇到空输出同样拒绝假成功，且 localVerification 为 null（不伪造通过）
  const reviewFailed = await runtime.tools.review.execute({
    goal: "[EMPTY_PERM_DENIED_ALWAYS] Empty review test",
    cwd: ROOT,
  });
  assert.equal(reviewFailed.status, "ERROR");
  assert.equal(reviewFailed.errorCode, "STRUCTURED_OUTPUT_MISSING");
  assert.equal(reviewFailed.localVerification, null);

  // 4. 带 jsonSchema 的 run 同样走统一完整性门禁
  const runRecovered = await runtime.tools.run.execute({
    prompt: "[EMPTY_PERM_DENIED_ONCE] extract json",
    jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
  });
  assert.equal(runRecovered.status, "SUCCESS");
  assert.equal(runRecovered.retryAttempt, 1);
  assert.equal(runRecovered.structuredOutput.ok, true);

  // 5. 带 jsonSchema 的后台 job 在无 structuredOutput 时终态为 ERROR 而非假 SUCCESS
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
  assert.equal(jobDone.result.errorCode, "STRUCTURED_OUTPUT_MISSING");
  assert.equal(jobDone.result.rawExitCode, 0);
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
