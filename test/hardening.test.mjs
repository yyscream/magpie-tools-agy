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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
