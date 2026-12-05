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
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-test-"));
  const runtime = createAgyRuntime(
    { directory: __dirname },
    {
      agyBin: MOCK_AGY,
      logDir,
      ...extraOptions,
    },
    {}
  );
  return { runtime, logDir };
}

test("run：透传全部官方 CLI flags 且默认开启 --sandbox、默认禁止跳过权限", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  const extraDir = os.tmpdir();
  const res = await runtime.tools.run.execute({
    prompt: "analyze architecture",
    conversation: "conv-123",
    model: "gemini-4-neon-high",
    effort: "high",
    agent: "architect",
    mode: "auto",
    addDirs: [extraDir],
    disableSlashCommands: true,
    printTimeout: "3m",
  });

  assert.equal(res.status, "SUCCESS");
  assert.equal(res.conversationId, "conv-123");
  const echoed = JSON.parse(res.response);
  assert.equal(echoed.flags.sandbox, true);
  assert.equal(echoed.flags.conversation, "conv-123");
  assert.equal(echoed.flags.model, "gemini-4-neon-high");
  assert.equal(echoed.flags.effort, "high");
  assert.equal(echoed.flags.agent, "architect");
  assert.equal(echoed.flags.mode, "auto");
  assert.deepEqual(echoed.flags.addDir, [path.resolve(extraDir)]);
  assert.equal(echoed.flags.disableSlashCommands, true);
  assert.equal(echoed.flags.printTimeout, "3m");
  assert.equal(echoed.flags.dangerouslySkipPermissions, false);

  // 默认拒绝 dangerouslySkipPermissions
  await assert.rejects(
    () => runtime.tools.run.execute({ prompt: "hi", dangerouslySkipPermissions: true }),
    /disabled by default/i
  );

  // 允许显式传入 jsonSchema 对象
  const schemaRes = await runtime.tools.run.execute({
    prompt: "structured test",
    jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
  });
  assert.equal(schemaRes.structuredOutput.ok, true);
});

test("continue：未传 conversation 时自动附加 --continue，传入时使用 --conversation", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  const resLast = await runtime.tools.continue.execute({ prompt: "keep going" });
  const echoedLast = JSON.parse(resLast.response);
  assert.equal(echoedLast.flags.continue, true);
  assert.equal(resLast.conversationId, "conv-continued-last");

  const resById = await runtime.tools.continue.execute({
    prompt: "resume thread",
    conversation: "conv-xyz",
  });
  const echoedById = JSON.parse(resById.response);
  assert.equal(echoedById.flags.continue, false);
  assert.equal(echoedById.flags.conversation, "conv-xyz");
});

test("plan / review：强制 --mode plan --sandbox 只读并返回结构化方案与 P0/P1/P2 审查结果", async (t) => {
  // 即使全局配置打开了 allowDangerousSkipPermissions 且 defaultSandbox=false，plan/review 仍必须强制只读安全策略
  const { runtime, logDir } = makeRuntime({
    defaultSandbox: false,
    allowDangerousSkipPermissions: true,
  });
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  const planRes = await runtime.tools.plan.execute({
    task: "Design retry queue",
    files: ["lib/limiter.mjs"],
  });
  assert.equal(planRes.status, "SUCCESS");
  assert.equal(planRes.effective.mode, "plan");
  assert.equal(planRes.effective.sandbox, true);
  assert.ok(planRes.plan);
  assert.match(planRes.plan.summary, /mode=plan, sandbox=true/);
  assert.ok(Array.isArray(planRes.plan.steps) && planRes.plan.steps.length > 0);

  const reviewRes = await runtime.tools.review.execute({
    target: "PR #1",
    diff: "+ const x = 1;",
    focus: "security",
  });
  assert.equal(reviewRes.status, "SUCCESS");
  assert.equal(reviewRes.effective.mode, "plan");
  assert.equal(reviewRes.effective.sandbox, true);
  assert.equal(reviewRes.review.overallVerdict, "request_changes");
  assert.equal(reviewRes.review.counts.p0, 1);
  assert.equal(reviewRes.review.counts.p1, 1);
  assert.equal(reviewRes.review.findings[0].severity, "P0");

  // 试图在 plan/review 中关闭 sandbox 或跳过权限或切换 mode 必须被拦截
  await assert.rejects(
    () => runtime.tools.plan.execute({ task: "x", sandbox: false }),
    /enforces --sandbox/i
  );
  await assert.rejects(
    () => runtime.tools.review.execute({ target: "x", dangerouslySkipPermissions: true }),
    /strictly forbidden/i
  );
  await assert.rejects(
    () => runtime.tools.review.execute({ target: "x", mode: "auto" }),
    /enforces --mode plan/i
  );
});

test("大输出截断与落盘日志文件 + 并发上限 maxConcurrentRuns=2 限流验证", async (t) => {
  const { runtime, logDir } = makeRuntime({ maxOutputChars: 1000, maxConcurrentRuns: 2 });
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  // 1. 大输出截断与完整落盘
  const big = await runtime.tools.run.execute({ prompt: "[BIG_OUTPUT]" });
  assert.equal(big.outputTruncated, true);
  assert.ok(big.originalResponseChars > 25_000);
  assert.ok(big.logFile && fs.existsSync(big.logFile));
  const saved = fs.readFileSync(big.logFile, "utf8");
  assert.ok(saved.startsWith("HEAD_MARKER_") && saved.endsWith("_TAIL_MARKER"));
  assert.ok(big.response.includes("HEAD_MARKER_") && big.response.includes("_TAIL_MARKER"));

  // 2. 并发限流（同时发起 3 个各耗时 150ms 的任务，峰值 active 不超过 2 且第 3 个排队）
  const p1 = runtime.tools.run.execute({ prompt: "[SLEEP:180] one" });
  const p2 = runtime.tools.run.execute({ prompt: "[SLEEP:180] two" });
  const p3 = runtime.tools.run.execute({ prompt: "[SLEEP:180] three" });

  await new Promise((r) => setTimeout(r, 40));
  const snap = runtime.limiter.snapshot();
  assert.equal(snap.active, 2);
  assert.equal(snap.queued, 1);

  const results = await Promise.all([p1, p2, p3]);
  assert.equal(results.every((r) => r.status === "SUCCESS"), true);
  assert.equal(runtime.limiter.snapshot().active, 0);
});

test("discover 与 status：返回模型、Agent、会话、额度、版本与合规快照", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  const discovered = await runtime.tools.discover.execute({ target: "all", limit: 10, sort: "age" });
  assert.equal(discovered.models.ok, true);
  assert.equal(discovered.models.items.length, 3);
  assert.equal(discovered.models.items[0].id, "gemini-4-neon-high");
  assert.equal(discovered.agents.ok, true);
  assert.equal(discovered.agents.items.length, 2);
  assert.equal(discovered.conversations.ok, true);
  assert.equal(discovered.conversations.totalCount, 2);
  assert.equal(discovered.conversations.conversations.length, 2);
  assert.equal(discovered.usage.ok, true);
  assert.equal(discovered.usage.groups[0].name, "Gemini Models");

  const status = await runtime.tools.status.execute({});
  assert.equal(status.agy.available, true);
  assert.equal(status.agy.version, "1.5.22-mock");
  assert.equal(status.compliance.officialLocalCliOnly, true);
  assert.equal(status.compliance.modelProxy, false);
  assert.equal(status.compliance.readsOAuthTokens, false);
  assert.equal(status.safety.defaultSandbox, true);
  assert.equal(status.safety.allowDangerousSkipPermissions, false);
  assert.equal(status.safety.maxConcurrentRuns, 2);
});
