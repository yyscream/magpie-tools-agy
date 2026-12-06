import crypto from "node:crypto";
import { materializeLargeJsonSchema, spawnAgyProcess, terminateChild } from "./agy-runner.mjs";
import { applyResolvedModelToEffective, inferEffortFromModel } from "./model-resolver.mjs";
import { sanitizeEnvelopeOutput } from "./output.mjs";
import {
  buildStructuredSafeRetryPrompt,
  classifyCliFailure,
  enforceStructuredOutputGate,
  resolveSchemaObject,
} from "./structured-gate.mjs";
import {
  assertNonEmptyString,
  assertOptionalInt,
  assertOptionalString,
  assertSafeId,
  buildAgyFlags,
} from "./validation.mjs";

const MAX_STDERR_TAIL = 8_000;
const MAX_RECENT_CLOSED_SESSIONS = 100;
const SESSION_LIFECYCLE_HINT =
  "Warm session stays resident in memory. Always call session_close(sessionId) when done to prevent cross-session mix-ups and free resources.";

// 官方 `agy --input-format stream-json` 中发送以下 CLI 内置斜杠命令会导致进程直接 exit 2 终止会话
const BLOCKED_STREAM_SLASH_COMMAND_RE =
  /^\/(model|usage|quota|effort|clear|new|exit|quit|logout|config|settings|help|agents|mcp|plugin|plugins|resume|switch|conversation|diff|context|changelog|credits|permissions|hooks|keybindings|skills|tasks|statusline|title)(?:\s|$)/i;

/**
 * 计算单轮增量 token 消耗（官方 stream-json 的 result.usage 为会话累计值）。
 */
function computeTurnUsage(currentUsage, previousUsage) {
  if (!currentUsage || typeof currentUsage !== "object") return null;
  if (!previousUsage || typeof previousUsage !== "object") {
    return { ...currentUsage };
  }
  const fields = ["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "total_tokens"];
  const delta = {};
  for (const key of fields) {
    if (typeof currentUsage[key] === "number") {
      const prev = typeof previousUsage[key] === "number" ? previousUsage[key] : 0;
      delta[key] = Math.max(0, currentUsage[key] - prev);
    }
  }
  return delta;
}

/**
 * 基于官方 `agy --input-format stream-json --output-format stream-json` 的常驻热会话管理器。
 * 特性：
 * - 单进程多轮对话，避免每次重复冷启动
 * - 显式追踪 requestedModel / resolvedModel / resolvedEffort 与可选 label / correlationId
 * - 会话内串行排队，受全局 ConcurrencyLimiter 控制
 * - 闲置自动释放（idleTimeoutMs）与进程退出兜底清理
 */
export class SessionManager {
  constructor(config, limiter, modelResolver = null) {
    this.config = config;
    this.limiter = limiter;
    this.modelResolver = modelResolver;
    this.sessions = new Map();
    this.recentlyClosed = new Map();
    this.stats = {
      totalOpened: 0,
      totalClosed: 0,
      totalGracefulClosed: 0,
      totalIdleClosed: 0,
      totalAborted: 0,
      totalTimedOut: 0,
      totalProcessFailed: 0,
      totalTurns: 0,
    };
  }

  /**
   * 打开一个新的常驻热会话；可选发送首轮 initialPrompt 预热。
   * internalOptions 仅供内部编排器强制开启只读规划模式与标注归属，不影响普通 session_open 默认行为。
   */
  async open(params = {}, signal, internalOptions = {}) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    this.#pruneClosed();
    if (this.sessions.size >= this.config.maxSessions) {
      throw new Error(
        `Maximum active sessions reached (${this.config.maxSessions}). Close an existing session with session_close first.`
      );
    }

    const idleTimeoutMs =
      assertOptionalInt(params.idleTimeoutMs, "idleTimeoutMs", 1_000, 24 * 60 * 60 * 1000) ??
      this.config.sessionIdleTimeoutMs;

    const label = assertOptionalString(params.label, "label", 128) ?? null;
    const correlationId = assertOptionalString(params.correlationId, "correlationId", 128) ?? null;
    const includeDebug = params.includeDebug === true;
    const owner = internalOptions.owner === "orchestration" ? "orchestration" : "user";
    const orchestrationId =
      typeof internalOptions.orchestrationId === "string" && internalOptions.orchestrationId
        ? internalOptions.orchestrationId
        : null;
    const readOnlyPlan = Boolean(internalOptions.readOnlyPlan);

    const initialPrompt =
      params.initialPrompt === undefined || params.initialPrompt === ""
        ? undefined
        : assertNonEmptyString(params.initialPrompt, "initialPrompt");

    const { cwd, args: flagArgs, effective } = buildAgyFlags(params, this.config, {
      readOnlyPlan,
      allowPrintTimeout: false,
      allowContinueFlags: true,
    });

    const requestedModel = effective.model;
    const requestedEffort = effective.effort;

    // 预先通过官方零消耗 /model 命令解析实际模型与推理强度（即便未显式指定）
    const resolvedMeta = this.modelResolver
      ? await this.modelResolver.resolve({
          cwd,
          requestedModel,
          requestedEffort,
          signal,
        })
      : {
          requestedModel,
          requestedEffort,
          resolvedModel: requestedModel,
          resolvedModelLabel: null,
          resolvedEffort: requestedEffort || inferEffortFromModel(requestedModel),
        };

    const effectiveWithResolved = applyResolvedModelToEffective(effective, resolvedMeta);

    // 官方要求：--input-format stream-json 必须搭配 --output-format stream-json，且绝不传 -p
    const rawCliArgs = ["--input-format", "stream-json", "--output-format", "stream-json", ...flagArgs];
    const schemaMaterialized = materializeLargeJsonSchema(rawCliArgs, this.config.logDir);
    const schemaObject = effective.hasJsonSchema ? resolveSchemaObject(params.jsonSchema, cwd) : null;
    let child;
    try {
      child = spawnAgyProcess(this.config.agyBin, schemaMaterialized.args, { cwd });
    } catch (err) {
      schemaMaterialized.cleanup();
      throw err;
    }

    const sessionId = `ses_${crypto.randomBytes(6).toString("hex")}`;
    const now = Date.now();
    const session = {
      sessionId,
      owner,
      orchestrationId,
      label,
      correlationId,
      child,
      schemaMaterialized,
      schemaObject,
      pid: child.pid ?? null,
      cwd,
      effective: effectiveWithResolved,
      modelInfo: resolvedMeta,
      includeDebug,
      idleTimeoutMs,
      createdAt: new Date(now).toISOString(),
      lastActivityAt: now,
      status: "open",
      closedReason: null,
      conversationId: effective.conversation ?? "",
      init: null,
      turnCount: 0,
      lastUsage: null,
      stderrTail: "",
      stdoutBuffer: "",
      activeTurn: null,
      turnQueue: Promise.resolve(),
      idleTimer: null,
      spawnError: null,
      exitCode: null,
      exitPromise: null,
    };

    session.exitPromise = new Promise((resolve) => {
      child.once("close", (code) => {
        session.exitCode = code ?? -1;
        this.#onProcessExit(session, code ?? -1);
        resolve(code ?? -1);
      });
    });

    child.once("error", (err) => {
      session.spawnError =
        err.code === "ENOENT"
          ? new Error(`Official agy CLI executable not found ('${this.config.agyBin}').`)
          : err;
      this.#onProcessExit(session, -1, session.spawnError);
    });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => this.#onStdoutChunk(session, chunk));

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      session.stderrTail = (session.stderrTail + chunk).slice(-MAX_STDERR_TAIL);
    });

    // 短暂等待检查进程是否立即 ENOENT 或异常崩溃
    await new Promise((resolve, reject) => {
      let done = false;
      let t = null;
      const finish = (err) => {
        if (done) return;
        done = true;
        if (t) clearTimeout(t);
        child.off("error", onStartupError);
        child.off("close", onStartupClose);
        if (err) reject(err);
        else resolve();
      };
      const onStartupError = () => finish(session.spawnError);
      const onStartupClose = (code) => {
        if (code !== 0) {
          finish(
            new Error(
              `agy stream-json session exited immediately (code=${code}): ${session.stderrTail.trim() || "no stderr"}`
            )
          );
        } else {
          finish(new Error("agy stream-json session closed unexpectedly before accepting input"));
        }
      };
      t = setTimeout(() => finish(), 40);
      t.unref?.();
      child.on("error", onStartupError);
      child.on("close", onStartupClose);
    }).catch((err) => {
      session.schemaMaterialized?.cleanup();
      throw err;
    });

    this.sessions.set(sessionId, session);
    this.stats.totalOpened += 1;
    this.#armIdleTimer(session);

    let initialTurn = null;
    if (initialPrompt !== undefined) {
      try {
        initialTurn = await this.send(
          {
            sessionId,
            prompt: initialPrompt,
            timeoutMs: params.turnTimeoutMs,
            maxOutputChars: params.maxOutputChars,
          },
          signal,
          internalOptions
        );
      } catch (err) {
        await this.close(sessionId, "initial_turn_failed").catch(() => {});
        throw err;
      }
    }

    return {
      sessionId,
      ...(session.owner === "orchestration" ? { owner: session.owner, orchestrationId: session.orchestrationId } : {}),
      label: session.label,
      correlationId: session.correlationId,
      status: session.status,
      pid: session.pid,
      requestedModel: session.modelInfo.requestedModel,
      resolvedModel: session.modelInfo.resolvedModel,
      resolvedModelLabel: session.modelInfo.resolvedModelLabel,
      resolvedEffort: session.modelInfo.resolvedEffort,
      conversationId: session.conversationId,
      duration: initialTurn ? initialTurn.duration : 0,
      usage: initialTurn ? initialTurn.usage : null,
      cwd: session.cwd,
      idleTimeoutMs: session.idleTimeoutMs,
      createdAt: session.createdAt,
      init: session.init,
      effective: session.effective,
      initialTurn,
      lifecycleHint: SESSION_LIFECYCLE_HINT,
    };
  }

  /**
   * 向已打开的热会话发送一轮 prompt，等待并返回该轮的 result 事件。
   */
  async send(params = {}, signal, internalOptions = {}) {
    const sessionId = assertSafeId(params.sessionId, "sessionId");
    const prompt = assertNonEmptyString(params.prompt, "prompt");

    // 前置拦截官方 stream-json 不支持的 CLI 内置斜杠命令，防止误杀已预热的热会话
    const slashMatch = prompt.trim().match(BLOCKED_STREAM_SLASH_COMMAND_RE);
    if (slashMatch) {
      throw new Error(
        `Slash command '/${slashMatch[1]}' is handled by agy CLI itself and would terminate a stream-json warm session. ` +
          "Use `discover`, `status`, or a standalone `run` call instead; your warm session remains open."
      );
    }

    const timeoutMs =
      assertOptionalInt(params.timeoutMs, "timeoutMs", 1_000, 60 * 60 * 1000) ?? 10 * 60 * 1000;
    const maxOutputChars =
      assertOptionalInt(params.maxOutputChars, "maxOutputChars", 512, 500_000) ??
      this.config.maxOutputChars;

    const session = this.sessions.get(sessionId);
    if (!session || session.status === "closed") {
      throw new Error(`Session not found or already closed: ${sessionId}`);
    }

    // 同一会话内串行化执行，防止多轮响应交叉错乱
    const runTurn = async () => {
      const firstResult = await this.limiter.run(
        () => this.#executeTurn(session, prompt, { timeoutMs, maxOutputChars, signal, internalOptions }),
        signal,
        "session"
      );

      if (
        session.effective.hasJsonSchema &&
        !internalOptions.skipStructuredGate &&
        !internalOptions.skipAutoRetry &&
        firstResult.status === "ERROR" &&
        firstResult.retryable === true &&
        firstResult.sessionAlive
      ) {
        const firstFailure = {
          errorCode: firstResult.errorCode,
          message: firstResult.error,
          rawExitCode: 0,
          rawStatus: firstResult.rawStatus ?? "SUCCESS",
          stderrSummary: firstResult.stderrSummary ?? "",
        };
        const retryPrompt = buildStructuredSafeRetryPrompt(prompt, firstFailure, "session");
        const secondResult = await this.limiter.run(
          () => this.#executeTurn(session, retryPrompt, { timeoutMs, maxOutputChars, signal, internalOptions }),
          signal,
          "session"
        );
        if (secondResult.status === "SUCCESS") {
          return {
            ...secondResult,
            retryAttempt: 1,
            recoveredFrom: firstFailure.errorCode,
            firstFailure,
          };
        }
        return {
          ...secondResult,
          status: "ERROR",
          retryable: false,
          retryAttempt: 1,
          firstFailure,
        };
      }

      return firstResult;
    };

    const chained = session.turnQueue.then(runTurn, runTurn);
    session.turnQueue = chained.catch(() => {});
    return chained;
  }

  /**
   * 优雅关闭热会话（先关闭 stdin 让 agy 正常退出，超时则 SIGTERM/SIGKILL）。
   */
  async close(sessionIdRaw, reason = "user_closed") {
    const sessionId = assertSafeId(sessionIdRaw, "sessionId");
    const session = this.sessions.get(sessionId);
    if (!session) {
      const prev = this.recentlyClosed.get(sessionId);
      if (prev) {
        return {
          ...prev,
          closed: true,
          alreadyClosed: true,
        };
      }
      return {
        sessionId,
        closed: false,
        reason: "not_found",
      };
    }

    this.#clearIdleTimer(session);
    const wasFinalized = Boolean(session.finalized);
    const outcome = reason === "idle_timeout" ? "idle" : "graceful";
    if (!wasFinalized) {
      session.status = "closed";
      session.closedReason = reason;
      session.closedOutcome = outcome;
    }

    if (session.activeTurn) {
      const turn = session.activeTurn;
      session.activeTurn = null;
      turn.reject(new Error(`Session ${sessionId} closed (${reason}) while turn was active`));
    }

    if (session.child.exitCode === null) {
      try {
        session.child.stdin?.end();
      } catch {
        // 忽略已关闭 stdin 错误
      }

      const exited = await Promise.race([
        session.exitPromise.then(() => true),
        new Promise((resolve) => {
          const t = setTimeout(() => resolve(false), 2_500);
          t.unref?.();
        }),
      ]);

      if (!exited) {
        terminateChild(session.child, 1_500);
        await Promise.race([
          session.exitPromise,
          new Promise((resolve) => {
            const t = setTimeout(resolve, 2_000);
            t.unref?.();
          }),
        ]);
      }
    }

    const closedRecord = this.#finalizeSession(session, reason, outcome);

    return {
      sessionId,
      label: session.label,
      correlationId: session.correlationId,
      closed: true,
      alreadyClosed: wasFinalized,
      reason: closedRecord?.reason ?? reason,
      outcome: closedRecord?.outcome ?? outcome,
      conversationId: session.conversationId,
      resolvedModel: session.modelInfo.resolvedModel,
      resolvedEffort: session.modelInfo.resolvedEffort,
      turnCount: session.turnCount,
      exitCode: session.exitCode,
    };
  }

  /**
   * 关闭全部活跃热会话（用于服务退出清理）。
   */
  async closeAll(reason = "shutdown") {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.close(id, reason).catch(() => {})));
  }

  /**
   * 返回当前会话状态快照（供 `status` 工具展示）。
   */
  snapshot() {
    this.#pruneClosed();
    const now = Date.now();
    const items = [];
    for (const s of this.sessions.values()) {
      items.push({
        sessionId: s.sessionId,
        owner: s.owner,
        orchestrationId: s.orchestrationId,
        label: s.label,
        correlationId: s.correlationId,
        status: s.status,
        pid: s.pid,
        conversationId: s.conversationId,
        cwd: s.cwd,
        requestedModel: s.modelInfo.requestedModel,
        resolvedModel: s.modelInfo.resolvedModel,
        resolvedEffort: s.modelInfo.resolvedEffort,
        model: s.modelInfo.resolvedModel,
        mode: s.effective.mode,
        sandbox: s.effective.sandbox,
        turnCount: s.turnCount,
        createdAt: s.createdAt,
        idleMs: Math.max(0, now - s.lastActivityAt),
        idleTimeoutMs: s.idleTimeoutMs,
      });
    }
    return {
      activeCount: items.length,
      maxSessions: this.config.maxSessions,
      defaultIdleTimeoutMs: this.config.sessionIdleTimeoutMs,
      stats: {
        ...this.stats,
        accountingInvariantOk: this.stats.totalOpened === items.length + this.stats.totalClosed,
      },
      sessions: items,
    };
  }

  async #executeTurn(session, prompt, { timeoutMs, maxOutputChars, signal, internalOptions = {} }) {
    if (session.status === "closed" || session.child.exitCode !== null) {
      throw new Error(`Session ${session.sessionId} is closed (reason=${session.closedReason ?? "exited"})`);
    }
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    this.#clearIdleTimer(session);
    session.status = "busy";
    session.lastActivityAt = Date.now();

    const turnStartedAt = Date.now();
    const steps = [];
    let deltaText = "";

    const rawResult = await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        session.activeTurn = null;
        resolve(val);
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        session.activeTurn = null;
        reject(err);
      };

      const onAbort = () => {
        terminateChild(session.child, 1_000);
        this.#finalizeSession(session, "aborted", "aborted");
        finishReject(createAbortError(signal.reason));
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          terminateChild(session.child, 1_000);
          this.#finalizeSession(session, "turn_timeout", "timeout");
          finishReject(new Error(`Session ${session.sessionId} turn timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }

      session.activeTurn = {
        onStep: (step) => {
          if (typeof step.text_delta === "string") {
            deltaText += step.text_delta;
          }
          steps.push({
            stepIndex: step.step_index ?? null,
            stepType: step.step_type ?? "unknown",
            state: step.state ?? "UNKNOWN",
            toolName: step.tool_name ?? null,
            durationSeconds: step.duration_seconds ?? null,
          });
        },
        resolve: finishResolve,
        reject: finishReject,
      };

      const payload = JSON.stringify({ event: "user", message: { content: prompt } }) + "\n";
      try {
        session.child.stdin.write(payload, "utf8");
      } catch (err) {
        finishReject(new Error(`Failed to write prompt to session ${session.sessionId}: ${err.message}`));
      }
    });

    session.turnCount += 1;
    this.stats.totalTurns += 1;
    session.lastActivityAt = Date.now();
    if (rawResult.conversation_id) {
      session.conversationId = rawResult.conversation_id;
    }

    const previousCumulativeUsage = session.lastUsage;
    const cumulativeUsage = rawResult.usage ?? null;
    const turnUsage = computeTurnUsage(cumulativeUsage, previousCumulativeUsage);
    if (cumulativeUsage) {
      session.lastUsage = cumulativeUsage;
    }

    const sessionAlive = session.status !== "closed" && session.child.exitCode === null;
    if (sessionAlive) {
      session.status = "open";
      this.#armIdleTimer(session);
    }

      const turnDurationMs = Date.now() - turnStartedAt;
      const executionSeconds = Number((turnDurationMs / 1000).toFixed(3));
      const rawResponseText = rawResult.response ?? deltaText;
      const cliStatus = rawResult.status ?? "SUCCESS";
      let structuredOutput = rawResult.structured_output ?? undefined;
      let gateResult = { ok: true, structuredOutput };
      const orchestrationEnabled = this.config.allowOrchestration !== false;

      if (session.effective.hasJsonSchema && !internalOptions.skipStructuredGate && cliStatus === "SUCCESS") {
        gateResult = enforceStructuredOutputGate({
          structuredOutput,
          rawResponse: rawResponseText,
          schema: session.schemaObject,
          exitCode: 0,
          cliStatus,
          stderr: session.stderrTail,
          orchestrationEnabled,
        });
        structuredOutput = gateResult.ok ? gateResult.structuredOutput : undefined;
      }

      const hasCliFailure = cliStatus !== "SUCCESS";
      const cliFailure = hasCliFailure
        ? classifyCliFailure({
            exitCode: 0,
            cliStatus,
            errorText: rawResult.error ?? rawResponseText,
            stderr: session.stderrTail,
            orchestrationEnabled,
          })
        : null;

      const hasStructured = structuredOutput !== undefined;
      const responseText = hasStructured
        ? buildCompactStructuredSummary(structuredOutput)
        : rawResponseText;
      const finalStatus = gateResult.ok ? cliStatus : "ERROR";

      const envelope = {
        sessionId: session.sessionId,
        label: session.label,
        correlationId: session.correlationId,
        sessionAlive,
        requestedModel: session.modelInfo.requestedModel,
        resolvedModel: session.modelInfo.resolvedModel,
        resolvedModelLabel: session.modelInfo.resolvedModelLabel,
        resolvedEffort: session.modelInfo.resolvedEffort,
        conversationId: rawResult.conversation_id ?? session.conversationId,
        status: finalStatus,
        ...(!gateResult.ok
          ? {
              errorCode: gateResult.errorCode,
              retryable: gateResult.retryable,
              permissionDenied: gateResult.permissionDenied === true,
              ...(gateResult.deniedPermission ? { deniedPermission: gateResult.deniedPermission } : {}),
              ...(gateResult.recommendedAction ? { recommendedAction: gateResult.recommendedAction } : {}),
              rawExitCode: 0,
              rawStatus: cliStatus,
              stderrSummary: gateResult.stderrSummary,
              ...(gateResult.validationErrors?.length ? { validationErrors: gateResult.validationErrors } : {}),
            }
          : cliFailure
            ? {
                errorCode: cliFailure.errorCode,
                retryable: cliFailure.retryable,
                permissionDenied: cliFailure.permissionDenied,
                ...(cliFailure.deniedPermission ? { deniedPermission: cliFailure.deniedPermission } : {}),
                recommendedAction: cliFailure.recommendedAction,
                rawExitCode: 0,
                rawStatus: cliStatus,
                stderrSummary: cliFailure.stderrSummary,
              }
            : {}),
        response: responseText,
        ...(internalOptions.returnRawOnStructured && rawResponseText ? { rawResponse: rawResponseText } : {}),
        structuredOutput,
        error: gateResult.ok ? rawResult.error ?? undefined : gateResult.message,
        duration: executionSeconds,
        executionSeconds,
        wallDurationMs: turnDurationMs,
        cumulativeDurationSeconds: rawResult.duration_seconds ?? null,
        cumulativeTurns: rawResult.num_turns ?? session.turnCount,
        usage: turnUsage,
        turnUsage,
        cumulativeUsage,
        stepCount: steps.length,
        toolsUsed: [...new Set(steps.map((s) => s.toolName).filter(Boolean))],
        effective: session.effective,
        lifecycleHint: sessionAlive ? SESSION_LIFECYCLE_HINT : undefined,
        stderr: session.stderrTail || undefined,
      };

    return sanitizeEnvelopeOutput(envelope, {
      logDir: this.config.logDir,
      prefix: `agy-session-${session.sessionId}`,
      maxChars: maxOutputChars,
    });
  }

  #onStdoutChunk(session, chunk) {
    session.stdoutBuffer += chunk;
    let newlineIdx;
    while ((newlineIdx = session.stdoutBuffer.indexOf("\n")) !== -1) {
      const line = session.stdoutBuffer.slice(0, newlineIdx).trim();
      session.stdoutBuffer = session.stdoutBuffer.slice(newlineIdx + 1);
      if (!line) continue;

      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        continue;
      }

      if (evt.event === "init") {
        if (evt.conversation_id) {
          session.conversationId = evt.conversation_id;
        }
        const rawInit = evt.init ?? {};
        if (rawInit.model) {
          session.modelInfo = {
            ...session.modelInfo,
            resolvedModel: rawInit.model,
            resolvedEffort:
              session.modelInfo.resolvedEffort || inferEffortFromModel(rawInit.model),
          };
          session.effective = applyResolvedModelToEffective(session.effective, session.modelInfo);
        }
        // 默认精简 init 摘要，不返回大体量 init.tools 数组，仅在 includeDebug=true 时返回
        session.init = {
          cwd: rawInit.cwd ?? session.cwd,
          permissionMode: rawInit.permission_mode ?? null,
          model: session.modelInfo.resolvedModel,
          effort: session.modelInfo.resolvedEffort,
          agent: rawInit.agent ?? session.effective.agent,
          toolCount: Array.isArray(rawInit.tools) ? rawInit.tools.length : null,
          ...(session.includeDebug && Array.isArray(rawInit.tools) ? { tools: rawInit.tools } : {}),
        };
      } else if (evt.event === "step_update" && evt.step_update) {
        if (evt.step_update.conversation_id && !session.conversationId) {
          session.conversationId = evt.step_update.conversation_id;
        }
        session.activeTurn?.onStep(evt.step_update);
      } else if (evt.event === "result" && evt.result) {
        if (evt.result.conversation_id) {
          session.conversationId = evt.result.conversation_id;
        }
        session.activeTurn?.resolve(evt.result);
      }
    }
  }

  #finalizeSession(session, reason, outcome = "graceful") {
    if (session.finalized) {
      const existing = this.recentlyClosed.get(session.sessionId);
      if (existing && session.exitCode !== null && existing.exitCode === null) {
        existing.exitCode = session.exitCode;
      }
      return existing ?? null;
    }

    session.finalized = true;
    this.#clearIdleTimer(session);
    session.status = "closed";
    if (!session.closedReason) {
      session.closedReason = reason || "closed";
    }
    this.sessions.delete(session.sessionId);
    session.schemaMaterialized?.cleanup();

    this.stats.totalClosed += 1;
    switch (outcome) {
      case "idle":
        this.stats.totalIdleClosed += 1;
        break;
      case "aborted":
        this.stats.totalAborted += 1;
        break;
      case "timeout":
        this.stats.totalTimedOut += 1;
        break;
      case "failed":
        this.stats.totalProcessFailed += 1;
        break;
      default:
        this.stats.totalGracefulClosed += 1;
        break;
    }

    const closedRecord = {
      sessionId: session.sessionId,
      label: session.label,
      correlationId: session.correlationId,
      closed: true,
      reason: session.closedReason,
      outcome,
      conversationId: session.conversationId,
      resolvedModel: session.modelInfo.resolvedModel,
      resolvedEffort: session.modelInfo.resolvedEffort,
      turnCount: session.turnCount,
      exitCode: session.exitCode,
      closedAt: new Date().toISOString(),
    };

    this.recentlyClosed.set(session.sessionId, closedRecord);
    if (this.recentlyClosed.size > MAX_RECENT_CLOSED_SESSIONS) {
      const oldestKey = this.recentlyClosed.keys().next().value;
      if (oldestKey !== undefined) {
        this.recentlyClosed.delete(oldestKey);
      }
    }
    return closedRecord;
  }

  #onProcessExit(session, code, err) {
    this.#clearIdleTimer(session);
    const reason = session.closedReason || (err ? `error:${err.message}` : `process_exited_${code}`);
    const outcome =
      session.closedOutcome ?? (err || (code !== 0 && code !== null) ? "failed" : "graceful");
    if (session.activeTurn) {
      const turn = session.activeTurn;
      session.activeTurn = null;
      turn.reject(
        err ??
          new Error(
            `agy session ${session.sessionId} exited unexpectedly (code=${code}): ${
              session.stderrTail.trim() || "no stderr"
            }`
          )
      );
    }
    this.#finalizeSession(session, reason, outcome);
  }

  #armIdleTimer(session) {
    this.#clearIdleTimer(session);
    if (session.status !== "open") return;
    session.idleTimer = setTimeout(() => {
      if (session.status === "open" && !session.activeTurn) {
        this.close(session.sessionId, "idle_timeout").catch(() => {});
      }
    }, session.idleTimeoutMs);
    session.idleTimer.unref?.();
  }

  #clearIdleTimer(session) {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  }

  #pruneClosed() {
    for (const [, session] of this.sessions.entries()) {
      if (session.finalized || session.status === "closed" || session.child.exitCode !== null) {
        const reason = session.closedReason || `process_exited_${session.child.exitCode ?? -1}`;
        const outcome =
          session.child.exitCode !== null && session.child.exitCode !== 0 ? "failed" : "graceful";
        this.#finalizeSession(session, reason, outcome);
      }
    }
  }
}

function buildCompactStructuredSummary(structuredOutput) {
  if (structuredOutput && typeof structuredOutput.summary === "string" && structuredOutput.summary.trim()) {
    const text = structuredOutput.summary.trim();
    return text.length > 240 ? `${text.slice(0, 237)}...` : text;
  }
  return "Structured output returned in structuredOutput.";
}

function createAbortError(reason) {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation aborted");
  err.name = "AbortError";
  return err;
}
