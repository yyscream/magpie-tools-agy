import crypto from "node:crypto";
import fs from "node:fs";
import {
  materializeLargeJsonSchema,
  preparePromptTransport,
  spawnAgyProcess,
  terminateChild,
} from "./agy-runner.mjs";
import { applyResolvedModelToEffective, inferEffortFromModel } from "./model-resolver.mjs";
import { createLogFilePath, sanitizeEnvelopeOutput } from "./output.mjs";
import {
  classifyCliFailure,
  enforceStructuredOutputGate,
  resolveSchemaObject,
} from "./structured-gate.mjs";
import {
  assertNonEmptyString,
  assertOptionalBoolean,
  assertOptionalInt,
  assertOptionalString,
  assertSafeId,
  buildAgyFlags,
} from "./validation.mjs";

const MAX_RECENT_EVENTS = 200;
const MAX_STDERR_TAIL = 8_000;
const TERMINAL_STATUSES = new Set(["SUCCESS", "ERROR", "CANCELED", "INTERRUPTED", "INVALID", "FAILED"]);

function buildCompactStructuredSummary(structuredOutput) {
  if (structuredOutput && typeof structuredOutput.summary === "string" && structuredOutput.summary.trim()) {
    const text = structuredOutput.summary.trim();
    return text.length > 240 ? `${text.slice(0, 237)}...` : text;
  }
  return "Structured output returned in structuredOutput.";
}

/**
 * 基于官方 `agy -p --output-format stream-json` 的后台异步长任务管理器。
 *
 * 耗时口径说明：
 * - `queueDurationMs`: 任务入队等待并发槽位的耗时（ms）= `startedAt - createdAt`
 * - `executionSeconds`: 底层 `agy` 实际执行耗时（s），优先取 agy `result.duration_seconds`
 * - `wallDurationMs`: 端到端墙钟总耗时（ms）= `(finishedAt ?? now) - createdAt`
 */
export class JobManager {
  constructor(config, limiter, modelResolver = null, runTracker = null) {
    this.config = config;
    this.limiter = limiter;
    this.modelResolver = modelResolver;
    this.runTracker = runTracker;
    this.jobs = new Map();
    this.stats = {
      totalStarted: 0,
      totalSucceeded: 0,
      totalFailed: 0,
      totalCanceled: 0,
    };
  }

  /**
   * 启动一个后台异步长任务。
   */
  async start(params = {}, signal) {
    this.#pruneExpired();

    const activeCount = [...this.jobs.values()].filter((j) => !j.done).length;
    if (activeCount >= this.config.maxJobs) {
      throw new Error(
        `Maximum active background jobs reached (${this.config.maxJobs}). Poll or cancel an existing job first.`
      );
    }

    const prompt = assertNonEmptyString(params.prompt, "prompt");
    const label = assertOptionalString(params.label, "label", 128) ?? null;
    const correlationId = assertOptionalString(params.correlationId, "correlationId", 128) ?? null;
    const includeSchema = assertOptionalBoolean(params.includeSchema, "includeSchema") === true;
    const includeDebug = assertOptionalBoolean(params.includeDebug, "includeDebug") === true;
    const maxOutputChars =
      assertOptionalInt(params.maxOutputChars, "maxOutputChars", 512, 500_000) ??
      this.config.maxOutputChars;

    const { cwd, args: flagArgs, effective } = buildAgyFlags(params, this.config, {
      allowPrintTimeout: true,
      allowContinueFlags: true,
    });

    const modelInfo = this.modelResolver
      ? await this.modelResolver.resolve({
          cwd,
          requestedModel: effective.model,
          requestedEffort: effective.effort,
          signal,
        })
      : {
          requestedModel: effective.model,
          requestedEffort: effective.effort,
          resolvedModel: effective.model,
          resolvedModelLabel: null,
          resolvedEffort: effective.effort || inferEffortFromModel(effective.model),
        };

    const effectiveWithResolved = applyResolvedModelToEffective(effective, modelInfo);

    const jobId = `job_${crypto.randomBytes(6).toString("hex")}`;
    const logFile = createLogFilePath(this.config.logDir, `agy-job-${jobId}`, "ndjson");
    const transport = preparePromptTransport(prompt, "stream-json", flagArgs);
    const schemaObject = effective.hasJsonSchema ? resolveSchemaObject(params.jsonSchema, cwd) : null;
    const createdAtMs = Date.now();

    const job = {
      jobId,
      label,
      correlationId,
      includeSchema,
      includeDebug,
      cwd,
      cliArgs: transport.cliArgs,
      stdinText: transport.stdinText,
      promptTransport: transport.transport,
      schemaObject,
      effective: effectiveWithResolved,
      modelInfo,
      maxOutputChars,
      logFile,
      status: "QUEUED",
      done: false,
      createdAt: new Date(createdAtMs).toISOString(),
      createdAtMs,
      startedAt: null,
      startedAtMs: null,
      finishedAt: null,
      finishedAtMs: null,
      pid: null,
      conversationId: effective.conversation ?? "",
      init: null,
      steps: new Map(),
      events: [],
      nextSeq: 1,
      partialResponse: "",
      partialResponseTruncated: false,
      usage: null,
      reportedExecutionSeconds: null,
      result: null,
      error: null,
      stderrTail: "",
      exitCode: null,
      child: null,
      abortController: new AbortController(),
      waiters: new Set(),
      logFd: null,
      lifecyclePromise: null,
    };

    this.jobs.set(jobId, job);
    this.stats.totalStarted += 1;
    this.runTracker?.startRun({
      runId: job.jobId,
      tool: "job",
      label: job.label,
      correlationId: job.correlationId,
      requestedModel: job.modelInfo.requestedModel,
      resolvedModel: job.modelInfo.resolvedModel,
      resolvedEffort: job.modelInfo.resolvedEffort,
      syncBudgetMs: 0,
    });
    this.#launchInBackground(job);

    return {
      jobId: job.jobId,
      runId: job.jobId,
      label: job.label,
      correlationId: job.correlationId,
      status: job.status,
      done: false,
      requestedModel: job.modelInfo.requestedModel,
      resolvedModel: job.modelInfo.resolvedModel,
      resolvedModelLabel: job.modelInfo.resolvedModelLabel,
      resolvedEffort: job.modelInfo.resolvedEffort,
      conversationId: job.conversationId,
      queueDurationMs: 0,
      executionSeconds: 0,
      wallDurationMs: 0,
      usage: null,
      createdAt: job.createdAt,
      startedAt: null,
      finishedAt: null,
      cwd: job.cwd,
      logFile: job.logFile,
      effective: job.effective,
    };
  }

  /**
   * 轮询后台任务的实时步骤进度与最终结果（支持可选 waitMs 长轮询与 sinceEvent 增量拉取）。
   */
  async poll(params = {}, signal) {
    this.#pruneExpired();
    const jobId = assertSafeId(params.jobId, "jobId");
    const waitMs = assertOptionalInt(params.waitMs, "waitMs", 0, 30_000) ?? 0;
    const sinceEvent = assertOptionalInt(params.sinceEvent, "sinceEvent", 0, 1_000_000) ?? 0;
    const includeSteps = assertOptionalBoolean(params.includeSteps, "includeSteps") ?? true;
    const includeEvents = assertOptionalBoolean(params.includeEvents, "includeEvents") ?? true;
    const includePartialResponse =
      assertOptionalBoolean(params.includePartialResponse, "includePartialResponse") ?? true;

    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Background job not found: ${jobId}`);
    }

    const hasNewEvents = () => job.events.some((e) => e.seq > sinceEvent);
    if (waitMs > 0 && !job.done && !hasNewEvents()) {
      await this.#waitForUpdate(job, waitMs, signal);
    }

    const stepsList = [...job.steps.values()].sort((a, b) => (a.stepIndex ?? 0) - (b.stepIndex ?? 0));
    const completedSteps = stepsList.filter((s) => s.state === "DONE").length;
    const activeStep = stepsList.find((s) => s.state === "ACTIVE") ?? null;
    const toolCalls = stepsList.filter((s) => s.stepType === "tool" || s.toolName).length;
    const latestSeq = job.nextSeq - 1;

    const timing = this.#computeTiming(job);

    const payload = {
      jobId: job.jobId,
      runId: job.jobId,
      label: job.label,
      correlationId: job.correlationId,
      status: job.status,
      done: job.done,
      pid: job.pid,
      requestedModel: job.modelInfo.requestedModel,
      resolvedModel: job.modelInfo.resolvedModel,
      resolvedModelLabel: job.modelInfo.resolvedModelLabel,
      resolvedEffort: job.modelInfo.resolvedEffort,
      conversationId: job.conversationId,
      queueDurationMs: timing.queueDurationMs,
      executionSeconds: timing.executionSeconds,
      wallDurationMs: timing.wallDurationMs,
      usage: job.result?.usage ?? job.usage,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      exitCode: job.exitCode,
      logFile: job.logFile,
      init: job.init,
      effective: job.effective,
      progress: {
        totalSteps: stepsList.length,
        completedSteps,
        activeStep,
        toolCalls,
        latestEventSeq: latestSeq,
      },
      error: job.error,
    };

    if (includeSteps) {
      payload.steps = stepsList;
    }
    if (includeEvents) {
      payload.events = job.events.filter((e) => e.seq > sinceEvent);
    }
    if (includePartialResponse && !job.done) {
      payload.partialResponse = job.partialResponse;
      if (job.partialResponseTruncated) {
        payload.partialResponseTruncated = true;
      }
    }
    if (job.done && job.result) {
      payload.result = job.result;
    }
    if (job.stderrTail) {
      payload.stderr = job.stderrTail;
    }

    return payload;
  }

  /**
   * 取消排队中或正在运行的后台任务。
   */
  async cancel(params = {}) {
    const jobId = assertSafeId(params.jobId, "jobId");
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Background job not found: ${jobId}`);
    }

    if (job.done) {
      return {
        jobId: job.jobId,
        label: job.label,
        correlationId: job.correlationId,
        canceled: false,
        status: job.status,
        reason: "already_finished",
      };
    }

    job.abortController.abort(new Error("Canceled by job_cancel"));
    if (job.child && job.child.exitCode === null) {
      terminateChild(job.child, 1_500);
    }

    this.#markFinished(job, "CANCELED", "Job canceled by caller");
    const timing = this.#computeTiming(job);

    return {
      jobId: job.jobId,
      runId: job.jobId,
      label: job.label,
      correlationId: job.correlationId,
      canceled: true,
      status: job.status,
      conversationId: job.conversationId,
      resolvedModel: job.modelInfo.resolvedModel,
      resolvedEffort: job.modelInfo.resolvedEffort,
      queueDurationMs: timing.queueDurationMs,
      executionSeconds: timing.executionSeconds,
      wallDurationMs: timing.wallDurationMs,
      logFile: job.logFile,
    };
  }

  /**
   * 终止所有尚未完成的后台任务，并等待仍在收尾的后台任务释放子进程与文件句柄（进程退出清理）。
   */
  async cancelAll() {
    const ids = [...this.jobs.values()].filter((j) => !j.done).map((j) => j.jobId);
    await Promise.all(ids.map((id) => this.cancel({ jobId: id }).catch(() => {})));
    const pendingLifecycles = [...this.jobs.values()]
      .map((j) => j.lifecyclePromise)
      .filter(Boolean);
    if (pendingLifecycles.length > 0) {
      await Promise.race([
        Promise.allSettled(pendingLifecycles),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 3_000);
          t.unref?.();
        }),
      ]);
    }
  }

  /**
   * 返回当前后台任务摘要（供 `status` 工具展示）。
   */
  snapshot() {
    this.#pruneExpired();
    const list = [];
    for (const job of this.jobs.values()) {
      const timing = this.#computeTiming(job);
      list.push({
        jobId: job.jobId,
        label: job.label,
        correlationId: job.correlationId,
        status: job.status,
        done: job.done,
        requestedModel: job.modelInfo.requestedModel,
        resolvedModel: job.modelInfo.resolvedModel,
        resolvedEffort: job.modelInfo.resolvedEffort,
        conversationId: job.conversationId,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        queueDurationMs: timing.queueDurationMs,
        executionSeconds: timing.executionSeconds,
        wallDurationMs: timing.wallDurationMs,
        stepCount: job.steps.size,
        latestEventSeq: job.nextSeq - 1,
        logFile: job.logFile,
      });
    }
    return {
      activeCount: list.filter((j) => !j.done).length,
      retainedCount: list.length,
      maxJobs: this.config.maxJobs,
      stats: { ...this.stats },
      jobs: list,
    };
  }

  #computeTiming(job) {
    const now = Date.now();
    const endMs = job.finishedAtMs ?? now;
    const wallDurationMs = Math.max(0, endMs - job.createdAtMs);
    const queueDurationMs =
      job.startedAtMs !== null
        ? Math.max(0, job.startedAtMs - job.createdAtMs)
        : wallDurationMs;
    const executionSeconds =
      job.reportedExecutionSeconds !== null
        ? job.reportedExecutionSeconds
        : job.startedAtMs !== null
          ? Number((Math.max(0, endMs - job.startedAtMs) / 1000).toFixed(3))
          : 0;

    return { queueDurationMs, executionSeconds, wallDurationMs };
  }

  #launchInBackground(job) {
    job.lifecyclePromise = (async () => {
      let release = null;
      let schemaMaterialized = null;
      try {
        release = await this.limiter.acquire(job.abortController.signal, "job");
        if (job.done || job.abortController.signal.aborted) {
          this.#markFinished(job, "CANCELED", "Job canceled before execution");
          return;
        }

        job.status = "RUNNING";
        job.startedAtMs = Date.now();
        job.startedAt = new Date(job.startedAtMs).toISOString();
        try {
          job.logFd = fs.openSync(job.logFile, "a", 0o600);
        } catch {
          job.logFd = null;
        }
        // 在日志首行记录关联元信息摘要，方便事后按 label/correlationId 审计
        this.#appendJobLog(
          job,
          `${JSON.stringify({
            event: "job_meta",
            jobId: job.jobId,
            label: job.label,
            correlationId: job.correlationId,
            requestedModel: job.modelInfo.requestedModel,
            resolvedModel: job.modelInfo.resolvedModel,
            resolvedEffort: job.modelInfo.resolvedEffort,
            createdAt: job.createdAt,
            startedAt: job.startedAt,
          })}\n`
        );
        this.#recordEvent(job, {
          type: "status",
          status: "RUNNING",
          label: job.label,
          correlationId: job.correlationId,
        });

        schemaMaterialized = materializeLargeJsonSchema(job.cliArgs, this.config.logDir);
        const child = spawnAgyProcess(this.config.agyBin, schemaMaterialized.args, { cwd: job.cwd });
        job.child = child;
        job.pid = child.pid ?? null;

        if (child.stdin) {
          child.stdin.on("error", () => {});
          if (job.stdinText !== undefined) {
            child.stdin.write(job.stdinText, "utf8");
          }
          child.stdin.end();
        }

        let stdoutBuffer = "";

        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk) => {
          // 先同步写入文件描述符，再触发 #handleNdjsonLine / 唤醒 job_poll，彻底消除读取竞态
          this.#appendJobLog(job, chunk);
          stdoutBuffer += chunk;
          let nl;
          while ((nl = stdoutBuffer.indexOf("\n")) !== -1) {
            const line = stdoutBuffer.slice(0, nl).trim();
            stdoutBuffer = stdoutBuffer.slice(nl + 1);
            if (!line) continue;
            this.#handleNdjsonLine(job, line);
          }
        });

        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk) => {
          job.stderrTail = (job.stderrTail + chunk).slice(-MAX_STDERR_TAIL);
        });

        await new Promise((resolve) => {
          child.once("error", (err) => {
            const message =
              err.code === "ENOENT"
                ? `Official agy CLI executable not found ('${this.config.agyBin}').`
                : err.message;
            this.#markFinished(job, "ERROR", message);
            resolve();
          });

          child.once("close", (code) => {
            job.exitCode = code ?? -1;
            if (stdoutBuffer.trim()) {
              this.#handleNdjsonLine(job, stdoutBuffer.trim());
              stdoutBuffer = "";
            }
            if (!job.done) {
              if (job.abortController.signal.aborted) {
                this.#markFinished(job, "CANCELED", "Job canceled");
              } else if (code === 0) {
                const timing = this.#computeTiming(job);
                const orchestrationEnabled = this.config.allowOrchestration !== false;
                if (job.effective.hasJsonSchema) {
                  const gateResult = enforceStructuredOutputGate({
                    structuredOutput: undefined,
                    rawResponse: job.partialResponse,
                    schema: job.schemaObject,
                    exitCode: 0,
                    cliStatus: "SUCCESS",
                    stderr: job.stderrTail,
                    orchestrationEnabled,
                  });
                  if (!gateResult.ok) {
                    job.result = sanitizeEnvelopeOutput(
                      {
                        jobId: job.jobId,
                        runId: job.jobId,
                        label: job.label,
                        correlationId: job.correlationId,
                        requestedModel: job.modelInfo.requestedModel,
                        resolvedModel: job.modelInfo.resolvedModel,
                        resolvedModelLabel: job.modelInfo.resolvedModelLabel,
                        resolvedEffort: job.modelInfo.resolvedEffort,
                        conversationId: job.conversationId,
                        status: "ERROR",
                        errorCode: gateResult.errorCode,
                        retryable: gateResult.retryable,
                        permissionDenied: gateResult.permissionDenied === true,
                        ...(gateResult.deniedPermission ? { deniedPermission: gateResult.deniedPermission } : {}),
                        ...(gateResult.recommendedAction ? { recommendedAction: gateResult.recommendedAction } : {}),
                        rawExitCode: 0,
                        rawStatus: "SUCCESS",
                        stderrSummary: gateResult.stderrSummary,
                        response: job.partialResponse,
                        error: gateResult.message,
                        queueDurationMs: timing.queueDurationMs,
                        executionSeconds: timing.executionSeconds,
                        wallDurationMs: timing.wallDurationMs,
                        usage: job.usage,
                        effective: job.effective,
                        stderr: job.stderrTail || undefined,
                      },
                      {
                        logDir: this.config.logDir,
                        prefix: `agy-job-${job.jobId}`,
                        maxChars: job.maxOutputChars,
                      }
                    );
                    this.#markFinished(job, "ERROR", gateResult.message);
                    resolve();
                    return;
                  }
                }
                job.result = sanitizeEnvelopeOutput(
                  {
                    jobId: job.jobId,
                    runId: job.jobId,
                    label: job.label,
                    correlationId: job.correlationId,
                    requestedModel: job.modelInfo.requestedModel,
                    resolvedModel: job.modelInfo.resolvedModel,
                    resolvedModelLabel: job.modelInfo.resolvedModelLabel,
                    resolvedEffort: job.modelInfo.resolvedEffort,
                    conversationId: job.conversationId,
                    status: "SUCCESS",
                    response: job.partialResponse,
                    queueDurationMs: timing.queueDurationMs,
                    executionSeconds: timing.executionSeconds,
                    wallDurationMs: timing.wallDurationMs,
                    usage: job.usage,
                    effective: job.effective,
                    stderr: job.stderrTail || undefined,
                  },
                  {
                    logDir: this.config.logDir,
                    prefix: `agy-job-${job.jobId}`,
                    maxChars: job.maxOutputChars,
                  }
                );
                this.#markFinished(job, "SUCCESS", null);
              } else {
                this.#markFinished(
                  job,
                  "ERROR",
                  job.stderrTail.trim() || `agy exited with code ${code}`
                );
              }
            }
            resolve();
          });
        });
      } catch (err) {
        if (!job.done) {
          if (job.abortController.signal.aborted || err?.name === "AbortError") {
            this.#markFinished(job, "CANCELED", "Job canceled while queued");
          } else {
            this.#markFinished(job, "ERROR", err?.message ?? String(err));
          }
        }
      } finally {
        schemaMaterialized?.cleanup();
        this.#closeJobLog(job);
        if (release) {
          const outcome =
            job.status === "SUCCESS"
              ? "completed"
              : job.status === "CANCELED" || job.status === "INTERRUPTED"
                ? "canceled"
                : "failed";
          release(outcome);
        }
      }
    })();
  }

  #closeJobLog(job) {
    if (job.logFd !== null) {
      try {
        fs.closeSync(job.logFd);
      } catch {
        // 忽略已关闭描述符错误
      }
      job.logFd = null;
    }
  }

  #appendJobLog(job, text) {
    if (job.logFd === null || !text) return;
    try {
      fs.writeSync(job.logFd, text, undefined, "utf8");
    } catch {
      // 忽略日志目录被外部移除等写入异常，不崩溃主进程
    }
  }

  #handleNdjsonLine(job, line) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      return;
    }

    if (evt.event === "init") {
      if (evt.conversation_id) {
        job.conversationId = evt.conversation_id;
      }
      const init = evt.init ?? {};
      if (init.model) {
        job.modelInfo = {
          ...job.modelInfo,
          resolvedModel: init.model,
          resolvedEffort: job.modelInfo.resolvedEffort || inferEffortFromModel(init.model),
        };
        job.effective = applyResolvedModelToEffective(job.effective, job.modelInfo);
      }
      job.init = {
        cwd: init.cwd ?? job.cwd,
        permissionMode: init.permission_mode ?? null,
        model: job.modelInfo.resolvedModel,
        effort: job.modelInfo.resolvedEffort,
        agent: init.agent ?? job.effective.agent,
        toolCount: Array.isArray(init.tools) ? init.tools.length : null,
        ...(job.includeDebug && Array.isArray(init.tools) ? { tools: init.tools } : {}),
      };
      this.#recordEvent(job, { type: "init", conversationId: job.conversationId, init: job.init });
      return;
    }

    if (evt.event === "step_update" && evt.step_update) {
      const s = evt.step_update;
      if (s.conversation_id && !job.conversationId) {
        job.conversationId = s.conversation_id;
      }
      if (s.usage) {
        job.usage = s.usage;
      }

      const idx = s.step_index ?? job.steps.size;
      const prev = job.steps.get(idx) ?? {
        stepIndex: idx,
        stepType: s.step_type ?? "unknown",
        state: s.state ?? "ACTIVE",
        toolName: s.tool_name ?? null,
        durationSeconds: null,
        usage: null,
        toolError: null,
        subagentCount: 0,
      };

      const updated = {
        ...prev,
        stepType: s.step_type ?? prev.stepType,
        state: s.state ?? prev.state,
        toolName: s.tool_name ?? prev.toolName,
        durationSeconds: s.duration_seconds ?? prev.durationSeconds,
        usage: s.usage ?? prev.usage,
        toolError: s.tool_info?.error?.message ?? prev.toolError,
        subagentCount: Array.isArray(s.subagent_info?.subagents)
          ? s.subagent_info.subagents.length
          : prev.subagentCount,
      };
      job.steps.set(idx, updated);

      if (typeof s.text_delta === "string" && s.text_delta.length > 0) {
        const previewCap = Math.min(job.maxOutputChars * 2, 128_000);
        if (job.partialResponse.length < previewCap) {
          const remaining = previewCap - job.partialResponse.length;
          job.partialResponse += s.text_delta.slice(0, remaining);
          if (s.text_delta.length > remaining) {
            job.partialResponseTruncated = true;
          }
        } else {
          job.partialResponseTruncated = true;
        }
      }

      this.#recordEvent(job, {
        type: "step_update",
        stepIndex: updated.stepIndex,
        stepType: updated.stepType,
        state: updated.state,
        toolName: updated.toolName,
        durationSeconds: updated.durationSeconds,
        textDeltaChars: typeof s.text_delta === "string" ? s.text_delta.length : 0,
      });
      return;
    }

    if (evt.event === "result" && evt.result) {
      const r = evt.result;
      if (r.conversation_id) {
        job.conversationId = r.conversation_id;
      }
      if (r.usage) {
        job.usage = r.usage;
      }
      if (typeof r.duration_seconds === "number") {
        job.reportedExecutionSeconds = r.duration_seconds;
      }
      let terminalStatus = TERMINAL_STATUSES.has(r.status) ? r.status : "SUCCESS";
      const timing = this.#computeTiming(job);
      let structuredOutput = r.structured_output ?? undefined;
      const rawResponse = r.response ?? job.partialResponse;
      let gateFailure = null;
      const orchestrationEnabled = this.config.allowOrchestration !== false;

      if (job.effective.hasJsonSchema && terminalStatus === "SUCCESS") {
        const gateResult = enforceStructuredOutputGate({
          structuredOutput,
          rawResponse,
          schema: job.schemaObject,
          exitCode: 0,
          cliStatus: terminalStatus,
          stderr: job.stderrTail,
          orchestrationEnabled,
        });
        if (!gateResult.ok) {
          gateFailure = gateResult;
          terminalStatus = "ERROR";
          structuredOutput = undefined;
        } else {
          structuredOutput = gateResult.structuredOutput;
        }
      }

      const cliFailure =
        !gateFailure && terminalStatus !== "SUCCESS"
          ? classifyCliFailure({
              exitCode: job.exitCode,
              cliStatus: terminalStatus,
              errorText: r.error ?? rawResponse,
              stderr: job.stderrTail,
              orchestrationEnabled,
            })
          : null;

      const hasStructured = structuredOutput !== undefined;

      job.result = sanitizeEnvelopeOutput(
        {
          jobId: job.jobId,
          runId: job.jobId,
          label: job.label,
          correlationId: job.correlationId,
          requestedModel: job.modelInfo.requestedModel,
          resolvedModel: job.modelInfo.resolvedModel,
          resolvedModelLabel: job.modelInfo.resolvedModelLabel,
          resolvedEffort: job.modelInfo.resolvedEffort,
          conversationId: r.conversation_id ?? job.conversationId,
          status: terminalStatus,
          ...(gateFailure
            ? {
                errorCode: gateFailure.errorCode,
                retryable: gateFailure.retryable,
                permissionDenied: gateFailure.permissionDenied === true,
                ...(gateFailure.deniedPermission ? { deniedPermission: gateFailure.deniedPermission } : {}),
                ...(gateFailure.recommendedAction ? { recommendedAction: gateFailure.recommendedAction } : {}),
                rawExitCode: 0,
                rawStatus: r.status ?? "SUCCESS",
                stderrSummary: gateFailure.stderrSummary,
                ...(gateFailure.validationErrors?.length ? { validationErrors: gateFailure.validationErrors } : {}),
              }
            : cliFailure
              ? {
                  errorCode: cliFailure.errorCode,
                  retryable: cliFailure.retryable,
                  permissionDenied: cliFailure.permissionDenied,
                  ...(cliFailure.deniedPermission ? { deniedPermission: cliFailure.deniedPermission } : {}),
                  recommendedAction: cliFailure.recommendedAction,
                  rawExitCode: job.exitCode,
                  rawStatus: r.status ?? terminalStatus,
                  stderrSummary: cliFailure.stderrSummary,
                }
              : {}),
          response: hasStructured ? buildCompactStructuredSummary(structuredOutput) : rawResponse,
          structuredOutput,
          ...(job.includeSchema && r.json_schema ? { jsonSchema: r.json_schema } : {}),
          error: gateFailure ? gateFailure.message : r.error ?? undefined,
          queueDurationMs: timing.queueDurationMs,
          executionSeconds: timing.executionSeconds,
          wallDurationMs: timing.wallDurationMs,
          numTurns: r.num_turns ?? null,
          usage: r.usage ?? job.usage,
          effective: job.effective,
          stderr: job.stderrTail || undefined,
        },
        {
          logDir: this.config.logDir,
          prefix: `agy-job-${job.jobId}`,
          maxChars: job.maxOutputChars,
        }
      );
      this.#markFinished(job, terminalStatus, gateFailure ? gateFailure.message : r.error ?? null);
    }
  }

  #recordEvent(job, eventData) {
    const entry = {
      seq: job.nextSeq,
      at: new Date().toISOString(),
      ...eventData,
    };
    job.nextSeq += 1;
    job.events.push(entry);
    if (job.events.length > MAX_RECENT_EVENTS) {
      job.events.splice(0, job.events.length - MAX_RECENT_EVENTS);
    }
    this.#notifyWaiters(job);
  }

  #markFinished(job, status, error) {
    if (job.done) return;
    job.done = true;
    job.status = status;
    if (error && !job.error) {
      job.error = error;
    }
    job.finishedAtMs = Date.now();
    job.finishedAt = new Date(job.finishedAtMs).toISOString();

    if (status === "SUCCESS") {
      this.stats.totalSucceeded += 1;
    } else if (status === "CANCELED" || status === "INTERRUPTED") {
      this.stats.totalCanceled += 1;
    } else {
      this.stats.totalFailed += 1;
    }

    // 任务进入终态后立即关闭同步日志描述符并同步更新 runTracker，防止 Windows 下句柄占用及保证事后反查一致
    this.#closeJobLog(job);
    const timing = this.#computeTiming(job);
    this.runTracker?.finishRun(job.jobId, {
      status: job.status,
      conversationId: job.conversationId,
      errorCode:
        job.result?.errorCode ??
        (status === "CANCELED" || status === "INTERRUPTED"
          ? "ABORTED"
          : status === "ERROR"
            ? classifyCliFailure({
                exitCode: job.exitCode,
                cliStatus: status,
                errorText: job.error ?? "",
                stderr: job.stderrTail,
                orchestrationEnabled: this.config.allowOrchestration !== false,
              }).errorCode
            : null),
      retryable: false,
      retryAttempt: 0,
      degraded: false,
      exitCode: job.exitCode,
      wallDurationMs: timing.wallDurationMs,
      error: job.error ?? null,
      stderrSummary: job.result?.stderrSummary ?? (job.stderrTail.trim().slice(0, 400) || null),
    });
    this.#recordEvent(job, { type: "finished", status, error: job.error });
  }

  #notifyWaiters(job) {
    for (const wake of job.waiters) {
      wake();
    }
    job.waiters.clear();
  }

  #waitForUpdate(job, waitMs, signal) {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        job.waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref?.();
      job.waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  #pruneExpired() {
    const cutoff = Date.now() - this.config.jobRetentionMs;
    for (const [id, job] of this.jobs.entries()) {
      if (job.done && job.finishedAtMs !== null && job.finishedAtMs < cutoff) {
        this.jobs.delete(id);
      }
    }
  }
}
