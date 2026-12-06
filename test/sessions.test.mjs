import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgyRuntime } from "../lib/plugin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_AGY = path.join(__dirname, "mock-agy.mjs");

function makeRuntime(extraOptions = {}) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-ses-"));
  const runtime = createAgyRuntime(
    { directory: __dirname },
    { agyBin: MOCK_AGY, logDir, ...extraOptions },
    {}
  );
  return { runtime, logDir };
}

test("热会话完整生命周期：省略模型仍返回实际模型/强度、透传 label/correlationId、多轮共享上下文与主动关闭", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const opened = await runtime.tools.session_open.execute({
    label: "arch-review",
    correlationId: "task-42",
    initialPrompt: "remember-apple",
  });

  assert.ok(opened.sessionId.startsWith("ses_"));
  assert.equal(opened.label, "arch-review");
  assert.equal(opened.correlationId, "task-42");
  assert.equal(opened.requestedModel, null);
  assert.equal(opened.resolvedModel, "gemini-4-neon-high");
  assert.equal(opened.resolvedEffort, "high");
  assert.equal(opened.status, "open");
  assert.equal(opened.initialTurn.response, "TURN_1:remember-apple");
  assert.ok(opened.conversationId.startsWith("conv-stream-"));
  // 默认精简 init 调试字段，不附带大体量 init.tools 数组
  assert.equal(opened.init?.tools, undefined);
  assert.equal(opened.init?.toolCount, 3);
  assert.match(opened.lifecycleHint, /session_close/i);

  // 第 2 轮验证同一进程上下文连续性与单轮增量 usage vs 累计 cumulativeUsage
  const turn2 = await runtime.tools.session_send.execute({
    sessionId: opened.sessionId,
    prompt: "[RECALL]",
  });
  assert.equal(turn2.status, "SUCCESS");
  assert.equal(turn2.label, "arch-review");
  assert.equal(turn2.correlationId, "task-42");
  assert.equal(turn2.requestedModel, null);
  assert.equal(turn2.resolvedModel, "gemini-4-neon-high");
  assert.equal(turn2.resolvedEffort, "high");
  assert.equal(typeof turn2.duration, "number");
  assert.equal(turn2.usage.total_tokens, 120, "turn usage should be per-turn delta (240 - 120)");
  assert.equal(turn2.turnUsage.total_tokens, 120);
  assert.equal(turn2.cumulativeUsage.total_tokens, 240);
  assert.equal(turn2.conversationId, opened.conversationId);
  assert.equal(turn2.cumulativeTurns, 2);
  assert.equal(turn2.response, "HISTORY:remember-apple");

  // P1 防误杀护栏：向热会话发送 /model 或 /usage 前置拦截，且热会话仍保持存活
  await assert.rejects(
    () => runtime.tools.session_send.execute({ sessionId: opened.sessionId, prompt: "/model" }),
    /would terminate a stream-json warm session/i
  );
  await assert.rejects(
    () => runtime.tools.session_send.execute({ sessionId: opened.sessionId, prompt: "/usage" }),
    /would terminate a stream-json warm session/i
  );

  // 确认被拦截后热会话依然健在，可继续第 3 轮对话
  const turn3 = await runtime.tools.session_send.execute({
    sessionId: opened.sessionId,
    prompt: "still alive",
  });
  assert.equal(turn3.status, "SUCCESS");
  assert.equal(turn3.cumulativeTurns, 3);
  assert.equal(turn3.response, "TURN_3:still alive");

  const status = await runtime.tools.status.execute({});
  assert.equal(status.sessions.activeCount, 1);
  assert.equal(status.sessions.sessions[0].label, "arch-review");
  assert.equal(status.sessions.sessions[0].resolvedModel, "gemini-4-neon-high");
  assert.equal(status.sessions.sessions[0].turnCount, 3);

  // 优雅关闭
  const closed = await runtime.tools.session_close.execute({ sessionId: opened.sessionId });
  assert.equal(closed.closed, true);
  assert.equal(closed.label, "arch-review");
  assert.equal(closed.exitCode, 0);

  // 关闭后继续发送应明确报错
  await assert.rejects(
    () => runtime.tools.session_send.execute({ sessionId: opened.sessionId, prompt: "after close" }),
    /not found or already closed/i
  );
});

test("热会话闲置超时自动释放资源", async (t) => {
  const { runtime, logDir } = makeRuntime({ sessionIdleTimeoutMs: 1_000 });
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const opened = await runtime.tools.session_open.execute({ idleTimeoutMs: 1_000 });
  assert.equal(runtime.sessionManager.snapshot().activeCount, 1);

  await new Promise((r) => setTimeout(r, 1_300));
  const snap = runtime.sessionManager.snapshot();
  assert.equal(snap.activeCount, 0);
  assert.equal(snap.stats.totalIdleClosed, 1);
});
