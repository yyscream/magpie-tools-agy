#!/usr/bin/env node
/**
 * 主控编排故障注入与状态机全矩阵一键验收脚本（零外部依赖，使用内置 mock-agy）。
 * 用法：node ./scripts/verify-orchestration-matrix.mjs   或   npm run verify:orchestration
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgyRuntime } from "../lib/plugin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MOCK_AGY = path.join(ROOT, "test", "mock-agy.mjs");

const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-orch-matrix-"));
const stateDir = path.join(logDir, "orchestrations");
const rt = createAgyRuntime(
  { directory: ROOT },
  { agyBin: MOCK_AGY, logDir, orchestrationStateDir: stateDir, maxActiveOrchestrations: 2 },
  {}
);

try {
  // 1. 超过 syncWaitMs 自动转 advancing 并通过 orch_status(waitMs) 恢复完成
  const s1 = await rt.tools.orch_start.execute({
    goal: "[ORCH_SLOW_RESUME] [ORCH_READONLY] Matrix advancing test",
    cwd: ROOT,
    maxPhases: 1,
    requireIndependentReview: false,
  });
  await rt.tools.orch_report.execute({
    orchestrationId: s1.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Stage 1 ok [ORCH_SLOW_RESUME]",
    evidence: ["ev"],
  });
  const adv = await rt.tools.orch_control.execute({
    orchestrationId: s1.orchestrationId,
    action: "resume",
    extraPhases: 3,
    syncWaitMs: 250,
  });
  assert.equal(adv.state, "advancing");

  const next = await rt.tools.orch_status.execute({
    orchestrationId: s1.orchestrationId,
    waitMs: 5_000,
  });
  assert.equal(next.state, "awaiting_executor");
  assert.equal(next.currentDirective.taskId, "task-002");

  const fin = await rt.tools.orch_report.execute({
    orchestrationId: s1.orchestrationId,
    taskId: "task-002",
    revision: 1,
    status: "done",
    summary: "Stage 2 ok",
    evidence: ["ev2"],
  });
  assert.equal(fin.state, "completed");

  // 2. turn 2 崩溃安全回到 paused，重放幂等不双倍扣费，resume 后完成
  const s2 = await rt.tools.orch_start.execute({
    goal: "[ORCH_CRASH_ONCE_ON_REPORT] [ORCH_READONLY] Matrix crash recovery",
    cwd: ROOT,
    requireIndependentReview: false,
  });
  const repPayload = {
    orchestrationId: s2.orchestrationId,
    taskId: "task-001",
    revision: 1,
    status: "done",
    summary: "Stage 1 before crash",
    evidence: ["ev"],
    stepsExecuted: 2,
  };
  const crashPaused = await rt.tools.orch_report.execute(repPayload);
  assert.equal(crashPaused.pauseReason, "orchestrator_turn_error");
  const crashReplay = await rt.tools.orch_report.execute(repPayload);
  assert.equal(crashReplay.idempotentReplay, true);
  assert.equal(crashReplay.budget.executorStepsUsed, 2);

  const resumed = await rt.tools.orch_control.execute({
    orchestrationId: s2.orchestrationId,
    action: "resume",
  });
  assert.equal(resumed.state, "awaiting_executor");
  await rt.tools.orch_control.execute({ orchestrationId: s2.orchestrationId, action: "cancel" });

  // 3. 核验全局会话 & 并发统计恒等式
  const finalStatus = await rt.tools.status.execute({});
  assert.equal(finalStatus.sessions.activeCount, 0);
  assert.equal(finalStatus.sessions.stats.accountingInvariantOk, true);
  assert.equal(finalStatus.sessions.stats.totalOpened, finalStatus.sessions.stats.totalClosed);
  assert.equal(finalStatus.concurrency.active, 0);
  assert.equal(finalStatus.concurrency.accountingInvariantOk, true);
  assert.equal(finalStatus.orchestration.activeCount, 0);

  console.log(
    JSON.stringify(
      {
        ok: true,
        pluginVersion: finalStatus.plugin.version,
        cases: {
          advancingAsyncResume: {
            advancingState: adv.state,
            polledState: next.state,
            finalState: fin.state,
          },
          crashRecoveryIdempotency: {
            pauseReason: crashPaused.pauseReason,
            replayedStepsUsed: crashReplay.budget.executorStepsUsed,
            resumedTaskId: resumed.currentDirective.taskId,
          },
        },
        sessions: finalStatus.sessions,
        concurrency: {
          active: finalStatus.concurrency.active,
          accountingInvariantOk: finalStatus.concurrency.accountingInvariantOk,
        },
      },
      null,
      2
    )
  );
} finally {
  await rt.shutdown();
  fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
