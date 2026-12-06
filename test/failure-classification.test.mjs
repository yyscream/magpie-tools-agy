import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgyRuntime } from "../lib/plugin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const MOCK_AGY = path.join(__dirname, "mock-agy.mjs");

function makeRuntime(extraOptions = {}) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-fc-"));
  const runtime = createAgyRuntime(
    { directory: ROOT },
    { agyBin: MOCK_AGY, logDir, ...extraOptions },
    {}
  );
  return { runtime, logDir };
}

test("v7 §4 P1：可控夹具逐一区分 6 类失败模式，绝不混合或对权限拒绝做无效重试", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. COMMAND_PERMISSION_AUTO_DENIED：retryable=false, retryAttempt=0, 保留诊断信息与 runId
  const cmdDenied = await runtime.tools.plan.execute({
    task: "[EMPTY_PERM_DENIED_ONCE] Reproducible command permission denial",
    cwd: ROOT,
    correlationId: "fc-cmd-denied",
  });
  assert.equal(cmdDenied.status, "ERROR");
  assert.equal(cmdDenied.errorCode, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.equal(cmdDenied.retryable, false);
  assert.equal(cmdDenied.permissionDenied, true);
  assert.equal(cmdDenied.deniedPermission, "command");
  assert.equal(cmdDenied.retryAttempt, 0);
  assert.equal(cmdDenied.rawExitCode, 0);
  assert.equal(cmdDenied.rawStatus, "SUCCESS");
  assert.match(cmdDenied.stderrSummary, /auto-denied/i);
  assert.ok(cmdDenied.runId?.startsWith("run_"));

  // 2. TOOL_PERMISSION_AUTO_DENIED（例如 "write" 权限被拒）
  const writeDenied = await runtime.tools.plan.execute({
    task: "[TOOL_PERM_DENIED_WRITE] Reproducible write permission denial",
    cwd: ROOT,
    correlationId: "fc-write-denied",
  });
  assert.equal(writeDenied.status, "ERROR");
  assert.equal(writeDenied.errorCode, "TOOL_PERMISSION_AUTO_DENIED");
  assert.equal(writeDenied.retryable, false);
  assert.equal(writeDenied.permissionDenied, true);
  assert.equal(writeDenied.deniedPermission, "write");
  assert.equal(writeDenied.retryAttempt, 0);

  // 3. 显式允许降级计划：明确 degraded=true、degradedReason 与 limitations，不伪装读取本地代码
  const degraded = await runtime.tools.plan.execute({
    task: "[EMPTY_PERM_DENIED_ONCE] Explicit degraded fallback",
    cwd: ROOT,
    allowDegradedOnPermissionDenied: true,
    correlationId: "fc-degraded",
  });
  assert.equal(degraded.status, "SUCCESS");
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.degradedReason, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.ok(Array.isArray(degraded.limitations) && degraded.limitations.length > 0);
  assert.equal(degraded.firstFailure?.errorCode, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.ok(degraded.structuredOutput?.assumptions?.some((a) => /without reading local files/i.test(a)));

  // 4. STRUCTURED_OUTPUT_MISSING：非权限类临时空结果允许安全重试 1 次
  const missingOnce = await runtime.tools.plan.execute({
    task: "[TRANSIENT_EMPTY_ONCE] Recover empty structured output",
    cwd: ROOT,
    correlationId: "fc-missing-once",
  });
  assert.equal(missingOnce.status, "SUCCESS");
  assert.equal(missingOnce.retryAttempt, 1);
  assert.equal(missingOnce.recoveredFrom, "STRUCTURED_OUTPUT_MISSING");
  assert.equal(missingOnce.firstFailure?.permissionDenied, false);

  // 5. STRUCTURED_OUTPUT_INVALID：Schema 校验失败安全重试 1 次并保留首次诊断
  const invalidOnce = await runtime.tools.run.execute({
    prompt: "[INVALID_SCHEMA_ONCE] Recover schema mismatch",
    jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    correlationId: "fc-invalid-once",
  });
  assert.equal(invalidOnce.status, "SUCCESS");
  assert.equal(invalidOnce.retryAttempt, 1);
  assert.equal(invalidOnce.recoveredFrom, "STRUCTURED_OUTPUT_INVALID");
  assert.ok(Array.isArray(invalidOnce.firstFailure?.validationErrors));
  assert.ok(invalidOnce.firstFailure.validationErrors.length > 0);

  // 6. PRINT_TIMEOUT：CLI exitCode=3 且 print timeout -> 明确分类为 PRINT_TIMEOUT（不误retry）
  const printTimeout = await runtime.tools.plan.execute({
    task: "[PRINT_TIMEOUT] Reproduce agy CLI print timeout",
    cwd: ROOT,
    printTimeout: "20s",
    correlationId: "fc-print-timeout",
  });
  assert.equal(printTimeout.status, "ERROR");
  assert.equal(printTimeout.errorCode, "PRINT_TIMEOUT");
  assert.equal(printTimeout.retryable, false);
  assert.equal(printTimeout.retryAttempt, 0);
  assert.equal(printTimeout.rawExitCode, 3);
  assert.equal(printTimeout.rawStatus, "ERROR");
  assert.match(printTimeout.error, /print timeout after 20s/i);

  // 7. CLI_EXECUTION_ERROR：普通非 0 CLI 故障独立归类
  const cliErr = await runtime.tools.run.execute({
    prompt: "[FAIL] general cli error",
    cwd: ROOT,
    correlationId: "fc-cli-error",
  });
  assert.equal(cliErr.status, "ERROR");
  assert.equal(cliErr.errorCode, "CLI_EXECUTION_ERROR");
  assert.equal(cliErr.retryable, false);

  // 8. 核对全部失败都可通过 recentRuns / correlationId / runId 准确追踪
  const trackedTimeout = await runtime.tools.status.execute({ runId: printTimeout.runId });
  assert.equal(trackedTimeout.recentRuns.runs.length, 1);
  assert.equal(trackedTimeout.recentRuns.runs[0].errorCode, "PRINT_TIMEOUT");
  assert.equal(trackedTimeout.recentRuns.runs[0].correlationId, "fc-print-timeout");
});

test("v7 §3 & §5：status.plugin 自检、printTimeout > syncBudgetMs 警告、后台 job runId 统一追踪、禁用编排时不推荐 orch_start", async (t) => {
  // 实例 A：默认（开启 orch_* 工具）
  const { runtime: rtDefault, logDir: logDirA } = makeRuntime();
  // 实例 B：关闭编排（allowOrchestration=false）
  const { runtime: rtNoOrch, logDir: logDirB } = makeRuntime({ allowOrchestration: false });

  t.after(async () => {
    await rtDefault.shutdown();
    await rtNoOrch.shutdown();
    fs.rmSync(logDirA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(logDirB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. status.plugin 清晰暴露版本与实际已注册工具列表
  const stA = await rtDefault.tools.status.execute({});
  assert.equal(stA.plugin.name, PKG.name);
  assert.equal(stA.plugin.version, PKG.version);
  assert.equal(stA.plugin.toolCount, 17);
  assert.equal(stA.plugin.orchestrationToolsRegistered, true);
  assert.ok(stA.plugin.exposedTools.includes("orch_start"));
  assert.match(stA.plugin.reloadHint, /magpie plugin update/i);

  const stB = await rtNoOrch.tools.status.execute({});
  assert.equal(stB.plugin.toolCount, 12);
  assert.equal(stB.plugin.orchestrationToolsRegistered, false);
  assert.equal(stB.plugin.exposedTools.includes("orch_start"), false);

  // 2. allowOrchestration=false 时，无论是权限拒绝还是预算超时，recommendedAction 绝不能推荐不存在的 orch_start
  const noOrchDenied = await rtNoOrch.tools.plan.execute({
    task: "[EMPTY_PERM_DENIED_ONCE] No orchestration enabled",
    cwd: ROOT,
  });
  assert.equal(noOrchDenied.errorCode, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.equal(noOrchDenied.recommendedAction.includes("orch_start"), false);
  assert.match(noOrchDenied.recommendedAction, /job_start/);

  const noOrchBudget = await rtNoOrch.tools.plan.execute({
    task: "[SLOW_SYNC_TIMEOUT] Budget exceed without orchestration",
    cwd: ROOT,
    syncBudgetMs: 600,
    printTimeout: "10m",
  });
  assert.equal(noOrchBudget.errorCode, "SYNC_BUDGET_EXCEEDED");
  assert.equal(noOrchBudget.error.includes("orch_start"), false);
  assert.equal(noOrchBudget.recommendedAction.includes("orch_start"), false);
  assert.match(noOrchBudget.recommendedAction, /job_start/);
  assert.ok(
    Array.isArray(noOrchBudget.warnings) &&
      noOrchBudget.warnings.some((w) => /printTimeout \(10m = 600000ms\) exceeds synchronous syncBudgetMs/i.test(w))
  );

  // 3. 后台 job_start 也统一携带 runId 并在 status({ runId }) 与 status({ correlationId }) 中可查，结束后 active 归零
  const bg = await rtDefault.tools.job_start.execute({
    prompt: "Background plan with unified runId tracking",
    mode: "plan",
    sandbox: true,
    label: "bg-v08-plan",
    correlationId: "v08-bg-track",
  });
  assert.ok(bg.jobId && bg.runId === bg.jobId);

  let bgDone = null;
  let sinceEvent = 0;
  for (let i = 0; i < 20; i += 1) {
    const p = await rtDefault.tools.job_poll.execute({ jobId: bg.jobId, waitMs: 500, sinceEvent });
    assert.equal(p.runId, bg.jobId);
    sinceEvent = p.progress.latestEventSeq;
    if (p.done) {
      bgDone = p;
      break;
    }
  }
  assert.ok(bgDone && bgDone.status === "SUCCESS");
  assert.equal(bgDone.result.runId, bg.jobId);

  const stJob = await rtDefault.tools.status.execute({ runId: bg.runId });
  assert.equal(stJob.recentRuns.activeCount, 0);
  assert.equal(stJob.recentRuns.runs.length, 1);
  assert.equal(stJob.recentRuns.runs[0].tool, "job");
  assert.equal(stJob.recentRuns.runs[0].status, "SUCCESS");
  assert.equal(stJob.recentRuns.runs[0].correlationId, "v08-bg-track");
});
