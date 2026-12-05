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
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-job-"));
  const runtime = createAgyRuntime(
    { directory: __dirname },
    { agyBin: MOCK_AGY, logDir, ...extraOptions },
    {}
  );
  return { runtime, logDir };
}

test("后台异步长任务：job_start 返回实际模型/强度与关联 ID -> job_poll 增量步骤进度 -> 完成并落盘", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  const started = await runtime.tools.job_start.execute({
    prompt: "[SLOW_STREAM] audit codebase",
    label: "security-audit",
    correlationId: "pr-101",
  });
  assert.ok(started.jobId.startsWith("job_"));
  assert.equal(started.label, "security-audit");
  assert.equal(started.correlationId, "pr-101");
  assert.equal(started.requestedModel, null);
  assert.equal(started.resolvedModel, "gemini-4-neon-high");
  assert.equal(started.resolvedEffort, "high");
  assert.equal(started.done, false);

  // 轮询直到结束，收集增量事件序列号
  let sinceEvent = 0;
  let seenEvents = 0;
  let finalPoll = null;

  for (let i = 0; i < 20; i += 1) {
    const poll = await runtime.tools.job_poll.execute({
      jobId: started.jobId,
      waitMs: 500,
      sinceEvent,
    });
    for (const evt of poll.events) {
      assert.ok(evt.seq > sinceEvent);
      sinceEvent = evt.seq;
      seenEvents += 1;
    }
    if (poll.done) {
      finalPoll = poll;
      break;
    }
  }

  assert.ok(finalPoll, "job should finish within polling window");
  assert.equal(finalPoll.status, "SUCCESS");
  assert.equal(finalPoll.label, "security-audit");
  assert.equal(finalPoll.correlationId, "pr-101");
  assert.equal(finalPoll.resolvedModel, "gemini-4-neon-high");
  assert.equal(finalPoll.resolvedEffort, "high");
  assert.equal(typeof finalPoll.duration, "number");
  assert.ok(finalPoll.usage && finalPoll.usage.total_tokens === 460);
  assert.ok(seenEvents >= 4, "should observe multiple incremental stream events");
  assert.ok(finalPoll.steps.some((s) => s.toolName === "read_file" && s.state === "DONE"));
  assert.ok(finalPoll.result.response.includes("audit codebase"));
  assert.equal(finalPoll.result.resolvedModel, "gemini-4-neon-high");
  assert.ok(fs.existsSync(finalPoll.logFile));
  const rawLog = fs.readFileSync(finalPoll.logFile, "utf8");
  assert.ok(rawLog.includes('"event":"result"'));
});

test("后台异步长任务：job_cancel 中途取消运行中的任务并释放并发槽位", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  const started = await runtime.tools.job_start.execute({
    prompt: "[VERY_SLOW] long analysis",
    label: "cancel-me",
  });

  // 等待进入 RUNNING 且收到 init
  await runtime.tools.job_poll.execute({ jobId: started.jobId, waitMs: 1_000, sinceEvent: 0 });
  const canceled = await runtime.tools.job_cancel.execute({ jobId: started.jobId });
  assert.equal(canceled.canceled, true);
  assert.equal(canceled.label, "cancel-me");
  assert.equal(canceled.status, "CANCELED");

  // 等待子进程退出并确认并发槽位归零
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(runtime.limiter.snapshot().active, 0);
});
