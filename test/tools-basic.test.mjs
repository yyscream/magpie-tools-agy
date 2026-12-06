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

test("P0：未指定模型和推理强度时，统一返回 requestedModel / resolvedModel / resolvedEffort / conversationId / duration / usage 且修复 effective.model=null", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 完全省略 model 与 effort
  const resDefault = await runtime.tools.run.execute({ prompt: "check default resolution" });
  assert.equal(resDefault.status, "SUCCESS");
  assert.equal(resDefault.requestedModel, null);
  assert.equal(resDefault.resolvedModel, "gemini-4-neon-high");
  assert.equal(resDefault.resolvedModelLabel, "Gemini 4 Neon (High)");
  assert.equal(resDefault.resolvedEffort, "high");
  assert.equal(resDefault.effective.model, "gemini-4-neon-high");
  assert.equal(resDefault.effective.effort, "high");
  assert.ok(resDefault.conversationId);
  assert.equal(typeof resDefault.duration, "number");
  assert.equal(resDefault.usage.total_tokens, 250);

  // 2. 仅指定 effort=xhigh、不指定 model，应准确解析出组合模型与强度
  const resEffortOnly = await runtime.tools.run.execute({
    prompt: "check effort override",
    effort: "xhigh",
  });
  assert.equal(resEffortOnly.requestedModel, null);
  assert.equal(resEffortOnly.resolvedModel, "gemini-4-neon-xhigh");
  assert.equal(resEffortOnly.resolvedEffort, "xhigh");
  assert.equal(resEffortOnly.effective.model, "gemini-4-neon-xhigh");
});

test("run：透传全部官方 CLI flags 且默认开启 --sandbox、默认禁止跳过权限", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const extraDir = os.tmpdir();
  const res = await runtime.tools.run.execute({
    prompt: "analyze architecture",
    label: "run-arch",
    correlationId: "corr-run-1",
    conversationId: "conv-123",
    model: "gemini-4-carbon-medium",
    effort: "medium",
    agent: "architect",
    mode: "auto",
    addDirs: [extraDir],
    disableSlashCommands: true,
    printTimeout: "3m",
  });

  assert.equal(res.status, "SUCCESS");
  assert.equal(res.label, "run-arch");
  assert.equal(res.correlationId, "corr-run-1");
  assert.equal(res.requestedModel, "gemini-4-carbon-medium");
  assert.equal(res.resolvedModel, "gemini-4-carbon-medium");
  assert.equal(res.resolvedEffort, "medium");
  assert.equal(res.conversationId, "conv-123");
  const echoed = JSON.parse(res.response);
  assert.equal(echoed.flags.sandbox, true);
  assert.equal(echoed.flags.conversation, "conv-123");
  assert.equal(echoed.flags.model, "gemini-4-carbon-medium");
  assert.equal(echoed.flags.effort, "medium");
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

  // 允许显式传入 jsonSchema 对象；默认不重复返回 jsonSchema
  const schemaRes = await runtime.tools.run.execute({
    prompt: "structured test",
    jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
  });
  assert.equal(schemaRes.structuredOutput.ok, true);
  assert.equal(schemaRes.jsonSchema, undefined);
  assert.equal(schemaRes.response, "Structured output returned in structuredOutput.");

  // 显式传 includeSchema=true 时才返回 jsonSchema
  const withSchemaRes = await runtime.tools.run.execute({
    prompt: "structured test with schema",
    jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    includeSchema: true,
    includeRawResponse: true,
  });
  assert.ok(withSchemaRes.jsonSchema);
  assert.ok(withSchemaRes.response.startsWith("{"));
});

test("continue 与 P1 并行防串会话护栏：串行可用且给提示，并行时拦截歧义 continueLast 并允许显式 conversationId", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 串行时省略 conversationId 仍兼容，并提示改用显式 conversationId
  const resLast = await runtime.tools.continue.execute({ prompt: "keep going" });
  const echoedLast = JSON.parse(resLast.response);
  assert.equal(echoedLast.flags.continue, true);
  assert.equal(resLast.conversationId, "conv-continued-last");
  assert.ok(Array.isArray(resLast.warnings) && resLast.warnings.length > 0);

  // 显式传 conversationId 不触发告警
  const resById = await runtime.tools.continue.execute({
    prompt: "resume thread",
    conversationId: "conv-xyz",
  });
  const echoedById = JSON.parse(resById.response);
  assert.equal(echoedById.flags.continue, false);
  assert.equal(echoedById.flags.conversation, "conv-xyz");
  assert.equal(resById.warnings, undefined);

  // 并行活动存在时（例如已有活跃热会话），歧义 continueLast 必须被拦截
  const ses = await runtime.tools.session_open.execute({ label: "parallel-check" });
  await assert.rejects(
    () => runtime.tools.continue.execute({ prompt: "ambiguous" }),
    /Ambiguous continueLast.*explicit conversationId/i
  );
  await assert.rejects(
    () => runtime.tools.run.execute({ prompt: "ambiguous", continueLast: true }),
    /Ambiguous continueLast.*explicit conversationId/i
  );

  // 即使在并行活动下，显式传 conversationId 依然畅通无阻
  const explicitDuringParallel = await runtime.tools.continue.execute({
    prompt: "safe explicit",
    conversationId: "conv-explicit-999",
  });
  assert.equal(explicitDuringParallel.conversationId, "conv-explicit-999");

  await runtime.tools.session_close.execute({ sessionId: ses.sessionId });
});

test("P0：plan / review 标准化 6 节上下文交接 + 7 要素结构化审查 + 第二意见声明 + 强制只读沙箱", async (t) => {
  // 即使全局配置打开了 allowDangerousSkipPermissions 且 defaultSandbox=false，plan/review 仍必须强制只读安全策略
  const { runtime, logDir } = makeRuntime({
    defaultSandbox: false,
    allowDangerousSkipPermissions: true,
  });
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const planRes = await runtime.tools.plan.execute({
    task: "Design retry queue",
    label: "plan-retry",
    correlationId: "corr-plan-1",
    background: "Current queue drops tasks on transient 429 errors.",
    files: ["lib/limiter.mjs"],
    knownConclusions: ["Concurrency limit must stay at 2"],
    constraints: ["Zero external dependencies"],
    acceptanceCriteria: ["npm test passes across Windows and Linux"],
    focus: ["Backpressure", "AbortSignal cancellation"],
  });
  assert.equal(planRes.status, "SUCCESS");
  assert.equal(planRes.label, "plan-retry");
  assert.equal(planRes.correlationId, "corr-plan-1");
  assert.equal(planRes.effective.mode, "plan");
  assert.equal(planRes.effective.sandbox, true);
  assert.equal(planRes.resolvedModel, "gemini-4-neon-high");
  assert.equal(planRes.resolvedEffort, "high");
  assert.equal(planRes.handoff.hasGoalAndBackground, true);
  assert.equal(planRes.handoff.filesCount, 1);
  assert.equal(planRes.handoff.knownConclusionsCount, 1);
  assert.equal(planRes.handoff.hasConstraintsOrAcceptance, true);
  assert.equal(planRes.handoff.hasFocusAreas, true);
  // P0 去重验收：仅在 structuredOutput 中出现一次，无重复 plan 字段，无完整 jsonSchema，response 为简短摘要
  assert.equal(planRes.plan, undefined);
  assert.equal(planRes.jsonSchema, undefined);
  assert.ok(planRes.structuredOutput);
  assert.match(planRes.structuredOutput.summary, /mode=plan, sandbox=true, handoff6=true, kc=true/);
  assert.equal(planRes.response, planRes.structuredOutput.summary);

  const reviewRes = await runtime.tools.review.execute({
    goal: "Audit PR #1 command execution safety",
    label: "review-pr1",
    correlationId: "corr-rev-1",
    background: "Migrated CLI invocation wrapper to spawn.",
    diff: "+ const x = 1;",
    files: ["lib/agy-runner.mjs"],
    knownConclusions: ["Mock tests pass locally"],
    constraints: ["No shell=true"],
    acceptanceCriteria: ["Zero P0 issues"],
    focus: ["Command injection", "Slot leak"],
  });
  assert.equal(reviewRes.status, "SUCCESS");
  assert.equal(reviewRes.label, "review-pr1");
  assert.equal(reviewRes.correlationId, "corr-rev-1");
  assert.equal(reviewRes.effective.mode, "plan");
  assert.equal(reviewRes.effective.sandbox, true);
  assert.equal(reviewRes.resolvedModel, "gemini-4-neon-high");
  assert.equal(reviewRes.resolvedEffort, "high");
  assert.equal(reviewRes.verificationRequired, true);
  assert.match(reviewRes.secondOpinionNotice, /second opinion/i);
  // P0 去重验收：仅在 structuredOutput 中出现一次，无重复 review 字段，无完整 jsonSchema
  assert.equal(reviewRes.review, undefined);
  assert.equal(reviewRes.jsonSchema, undefined);
  assert.match(reviewRes.structuredOutput.summary, /mode=plan, sandbox=true, handoff6=true, kc=true/);
  assert.equal(reviewRes.response, reviewRes.structuredOutput.summary);
  assert.equal(reviewRes.structuredOutput.overallVerdict, "request_changes");
  assert.equal(reviewRes.structuredOutput.counts.p0, 1);
  assert.equal(reviewRes.structuredOutput.counts.p1, 1);

  // 验证每项发现包含全部 7 大核心要素
  for (const finding of reviewRes.structuredOutput.findings) {
    assert.ok(["P0", "P1", "P2"].includes(finding.severity));
    assert.equal(typeof finding.file, "string");
    assert.equal(typeof finding.line, "number");
    assert.ok(finding.mechanism.length > 0);
    assert.ok(finding.triggerCondition.length > 0);
    assert.ok(finding.evidence.length > 0);
    assert.ok(finding.impact.length > 0);
    assert.ok(["high", "medium", "low"].includes(finding.confidence));
    assert.ok(finding.suggestion.length > 0);
    assert.ok(finding.verification.length > 0);
  }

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
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 大输出截断与完整落盘
  const big = await runtime.tools.run.execute({ prompt: "[BIG_OUTPUT]" });
  assert.equal(big.outputTruncated, true);
  assert.ok(big.originalResponseChars > 25_000);
  assert.ok(big.logFile && fs.existsSync(big.logFile));
  const saved = fs.readFileSync(big.logFile, "utf8");
  assert.ok(saved.startsWith("HEAD_MARKER_") && saved.endsWith("_TAIL_MARKER"));
  assert.ok(big.response.includes("HEAD_MARKER_") && big.response.includes("_TAIL_MARKER"));

  // 2. 并发限流（先预热缓存避免探测波动，再同时发起 3 个各耗时 180ms 的任务）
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

test("discover 与 status：返回模型、Agent、会话、额度、默认生效模型/强度、版本与合规快照", async (t) => {
  const { runtime, logDir } = makeRuntime();
  t.after(async () => {
    await runtime.shutdown();
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const discovered = await runtime.tools.discover.execute({ target: "all", limit: 10, sort: "age" });
  assert.equal(discovered.models.ok, true);
  assert.equal(discovered.models.items.length, 4);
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
  assert.equal(status.agy.defaultResolvedModel, "gemini-4-neon-high");
  assert.equal(status.agy.defaultResolvedEffort, "high");
  assert.equal(status.compliance.officialLocalCliOnly, true);
  assert.equal(status.compliance.modelProxy, false);
  assert.equal(status.compliance.readsOAuthTokens, false);
  assert.equal(status.safety.defaultSandbox, true);
  assert.equal(status.safety.allowDangerousSkipPermissions, false);
  assert.equal(status.safety.maxConcurrentRuns, 2);
});
