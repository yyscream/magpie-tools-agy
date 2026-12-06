#!/usr/bin/env node
/**
 * 可控失败分类一键复核脚本（零外部依赖，使用内置 mock-agy 确定性复现 v7 §4 全部失败与降级场景）。
 * 用法：node ./scripts/verify-failure-matrix.mjs   或   npm run verify:failures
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

const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-matrix-"));
const rt = createAgyRuntime(
  { directory: ROOT },
  { agyBin: MOCK_AGY, logDir },
  {}
);

try {
  const st = await rt.tools.status.execute({});
  assert.equal(st.plugin.orchestrationToolsRegistered, true);

  const cmdDenied = await rt.tools.plan.execute({
    task: "[EMPTY_PERM_DENIED_ONCE] Matrix check command permission auto-denied",
    cwd: ROOT,
    correlationId: "matrix-cmd-denied",
  });
  assert.equal(cmdDenied.errorCode, "COMMAND_PERMISSION_AUTO_DENIED");
  assert.equal(cmdDenied.retryable, false);
  assert.equal(cmdDenied.retryAttempt, 0);

  const writeDenied = await rt.tools.plan.execute({
    task: "[TOOL_PERM_DENIED_WRITE] Matrix check write permission auto-denied",
    cwd: ROOT,
    correlationId: "matrix-write-denied",
  });
  assert.equal(writeDenied.errorCode, "TOOL_PERMISSION_AUTO_DENIED");
  assert.equal(writeDenied.retryable, false);
  assert.equal(writeDenied.retryAttempt, 0);

  const degraded = await rt.tools.plan.execute({
    task: "[EMPTY_PERM_DENIED_ONCE] Matrix check degraded fallback",
    cwd: ROOT,
    allowDegradedOnPermissionDenied: true,
    correlationId: "matrix-degraded",
  });
  assert.equal(degraded.status, "SUCCESS");
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.degradedReason, "COMMAND_PERMISSION_AUTO_DENIED");

  const emptyRecovered = await rt.tools.plan.execute({
    task: "[TRANSIENT_EMPTY_ONCE] Matrix check transient empty",
    cwd: ROOT,
    correlationId: "matrix-transient-empty",
  });
  assert.equal(emptyRecovered.status, "SUCCESS");
  assert.equal(emptyRecovered.retryAttempt, 1);
  assert.equal(emptyRecovered.recoveredFrom, "STRUCTURED_OUTPUT_MISSING");

  const schemaRecovered = await rt.tools.run.execute({
    prompt: "[INVALID_SCHEMA_ONCE] Matrix check invalid schema",
    jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    correlationId: "matrix-invalid-schema",
  });
  assert.equal(schemaRecovered.status, "SUCCESS");
  assert.equal(schemaRecovered.retryAttempt, 1);
  assert.equal(schemaRecovered.recoveredFrom, "STRUCTURED_OUTPUT_INVALID");

  const printTimeout = await rt.tools.plan.execute({
    task: "[PRINT_TIMEOUT] Matrix check print timeout",
    cwd: ROOT,
    printTimeout: "20s",
    correlationId: "matrix-print-timeout",
  });
  assert.equal(printTimeout.errorCode, "PRINT_TIMEOUT");
  assert.equal(printTimeout.retryable, false);
  assert.equal(printTimeout.rawExitCode, 3);

  const budgetExceeded = await rt.tools.plan.execute({
    task: "[SLOW_SYNC_TIMEOUT] Matrix check sync budget",
    cwd: ROOT,
    syncBudgetMs: 600,
    correlationId: "matrix-sync-budget",
  });
  assert.equal(budgetExceeded.errorCode, "SYNC_BUDGET_EXCEEDED");
  assert.equal(budgetExceeded.retryable, false);

  const finalStatus = await rt.tools.status.execute({});
  assert.equal(finalStatus.concurrency.active, 0);
  assert.equal(finalStatus.concurrency.accountingInvariantOk, true);

  console.log(
    JSON.stringify(
      {
        ok: true,
        pluginVersion: st.plugin.version,
        toolCount: st.plugin.toolCount,
        orchestrationToolsRegistered: st.plugin.orchestrationToolsRegistered,
        cases: {
          commandPermissionDenied: {
            errorCode: cmdDenied.errorCode,
            retryable: cmdDenied.retryable,
            retryAttempt: cmdDenied.retryAttempt,
            runId: cmdDenied.runId,
          },
          toolPermissionDenied: {
            errorCode: writeDenied.errorCode,
            deniedPermission: writeDenied.deniedPermission,
            retryable: writeDenied.retryable,
            retryAttempt: writeDenied.retryAttempt,
          },
          degradedFallback: {
            status: degraded.status,
            degraded: degraded.degraded,
            degradedReason: degraded.degradedReason,
            retryAttempt: degraded.retryAttempt,
          },
          transientEmptyRecovered: {
            status: emptyRecovered.status,
            retryAttempt: emptyRecovered.retryAttempt,
            recoveredFrom: emptyRecovered.recoveredFrom,
          },
          invalidSchemaRecovered: {
            status: schemaRecovered.status,
            retryAttempt: schemaRecovered.retryAttempt,
            recoveredFrom: schemaRecovered.recoveredFrom,
          },
          printTimeout: {
            errorCode: printTimeout.errorCode,
            rawExitCode: printTimeout.rawExitCode,
            retryable: printTimeout.retryable,
            retryAttempt: printTimeout.retryAttempt,
          },
          syncBudgetExceeded: {
            errorCode: budgetExceeded.errorCode,
            budgetExceeded: budgetExceeded.budgetExceeded,
            runId: budgetExceeded.runId,
          },
        },
        accountingInvariantOk: finalStatus.concurrency.accountingInvariantOk,
      },
      null,
      2
    )
  );
} finally {
  await rt.shutdown();
  fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
