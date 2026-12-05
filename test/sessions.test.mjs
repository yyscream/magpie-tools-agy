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

test("热会话完整生命周期：session_open -> 多轮 session_send 共享上下文 -> session_close", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  const opened = await runtime.tools.session_open.execute({
    model: "gemini-4-neon-high",
    initialPrompt: "remember-apple",
  });

  assert.ok(opened.sessionId.startsWith("ses_"));
  assert.equal(opened.status, "open");
  assert.equal(opened.initialTurn.response, "TURN_1:remember-apple");
  assert.ok(opened.conversationId.startsWith("conv-stream-"));

  // 第 2 轮验证同一进程上下文连续性
  const turn2 = await runtime.tools.session_send.execute({
    sessionId: opened.sessionId,
    prompt: "[RECALL]",
  });
  assert.equal(turn2.status, "SUCCESS");
  assert.equal(turn2.conversationId, opened.conversationId);
  assert.equal(turn2.cumulativeTurns, 2);
  assert.equal(turn2.response, "HISTORY:remember-apple");

  const status = await runtime.tools.status.execute({});
  assert.equal(status.sessions.activeCount, 1);
  assert.equal(status.sessions.sessions[0].turnCount, 2);

  // 优雅关闭
  const closed = await runtime.tools.session_close.execute({ sessionId: opened.sessionId });
  assert.equal(closed.closed, true);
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
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  const opened = await runtime.tools.session_open.execute({ idleTimeoutMs: 1_000 });
  assert.equal(runtime.sessionManager.snapshot().activeCount, 1);

  await new Promise((r) => setTimeout(r, 1_300));
  const snap = runtime.sessionManager.snapshot();
  assert.equal(snap.activeCount, 0);
  assert.equal(snap.stats.totalIdleClosed, 1);
});
