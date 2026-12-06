import crypto from "node:crypto";
import {
  materializeLargeJsonSchema,
  parseAgentsOutput,
  parseConversationsOutput,
  parseJsonEnvelope,
  parseModelsOutput,
  parseUsageOutput,
  preparePromptTransport,
  runAgyCommand,
} from "./agy-runner.mjs";
import { applyResolvedModelToEffective } from "./model-resolver.mjs";
import { sanitizeEnvelopeOutput } from "./output.mjs";
import { verifyReviewResult } from "./review-verifier.mjs";
import {
  buildPlanPrompt,
  buildReviewPrompt,
  PLAN_JSON_SCHEMA,
  REVIEW_JSON_SCHEMA,
  SECOND_OPINION_NOTICE,
  summarizeHandoffContext,
} from "./schemas.mjs";
import {
  buildDegradedFallbackPrompt,
  buildStructuredSafeRetryPrompt,
  classifyCliFailure,
  enforceStructuredOutputGate,
  resolveSchemaObject,
} from "./structured-gate.mjs";
import {
  assertNonEmptyString,
  assertOptionalBoolean,
  assertOptionalInt,
  assertOptionalString,
  assertPlainObject,
  buildAgyFlags,
  parseGoDurationMs,
  resolveDirectory,
} from "./validation.mjs";

// 所有执行入口通用的关联标识字段（贯穿结果、状态、事件与日志）
const CORRELATION_PROPERTIES = {
  label: {
    type: "string",
    description: "Optional human-readable label for tracking and disambiguating parallel runs, sessions, or jobs.",
  },
  correlationId: {
    type: "string",
    description: "Optional caller-supplied correlation ID echoed back in results, statuses, events, and logs.",
  },
};

// 共用的 agy 执行选项 JSON Schema 字段定义（避免使用 oneOf，确保所有 MCP 客户端 100% 原生识别）
const COMMON_RUN_PROPERTIES = {
  cwd: {
    type: "string",
    description: "Working directory for agy CLI execution (defaults to plugin workspace directory).",
  },
  ...CORRELATION_PROPERTIES,
  model: {
    type: "string",
    description: "Optional agy model slug (see discover target='models', e.g. gemini-4-neon-high).",
  },
  effort: {
    type: "string",
    enum: ["low", "medium", "high", "xhigh", "max"],
    description: "Optional reasoning effort level.",
  },
  agent: {
    type: "string",
    description: "Optional custom agent name (see discover target='agents').",
  },
  mode: {
    type: "string",
    enum: ["default", "accept-edits", "auto", "plan"],
    description: "Execution mode passed to --mode (omitted for 'default').",
  },
  addDirs: {
    type: "array",
    items: { type: "string" },
    description: "Additional directories passed via repeatable --add-dir.",
  },
  sandbox: {
    type: "boolean",
    description: "Run inside terminal sandbox (--sandbox). Defaults to true for safety.",
  },
  jsonSchema: {
    type: "object",
    description:
      "Optional JSON Schema object passed to --json-schema (runtime also accepts a JSON string or .json file path).",
  },
  includeSchema: {
    type: "boolean",
    description: "Include the enforced jsonSchema definition in the response (default false to save context tokens).",
  },
  includeRawResponse: {
    type: "boolean",
    description:
      "When structuredOutput is present, return the raw JSON string in response instead of a short summary (default false).",
  },
  disableSlashCommands: {
    type: "boolean",
    description: "Disable slash command and skill expansion in print mode (--disable-slash-commands).",
  },
  printTimeout: {
    type: "string",
    description: "Optional Go duration timeout for --print-timeout (e.g. '5m', '120s', '0s').",
  },
  syncBudgetMs: {
    type: "integer",
    minimum: 500,
    maximum: 3600000,
    description:
      "Total synchronous wall-clock budget in milliseconds across initial attempt and any retry (defaults to plugin defaultSyncBudgetMs, 45000ms to finish cleanly before ~55s outer MCP timeouts).",
  },
  dangerouslySkipPermissions: {
    type: "boolean",
    description:
      "Auto-approve all tool permission requests (--dangerously-skip-permissions). Disabled by default unless explicitly opted in via plugin config.",
  },
  maxOutputChars: {
    type: "integer",
    minimum: 512,
    maximum: 500000,
    description: "Override response truncation threshold in characters; oversized output is spilled to a log file.",
  },
};

const READONLY_COMMON_PROPERTIES = {
  cwd: COMMON_RUN_PROPERTIES.cwd,
  ...CORRELATION_PROPERTIES,
  model: COMMON_RUN_PROPERTIES.model,
  effort: COMMON_RUN_PROPERTIES.effort,
  agent: COMMON_RUN_PROPERTIES.agent,
  addDirs: COMMON_RUN_PROPERTIES.addDirs,
  includeSchema: COMMON_RUN_PROPERTIES.includeSchema,
  includeRawResponse: COMMON_RUN_PROPERTIES.includeRawResponse,
  disableSlashCommands: COMMON_RUN_PROPERTIES.disableSlashCommands,
  printTimeout: COMMON_RUN_PROPERTIES.printTimeout,
  syncBudgetMs: COMMON_RUN_PROPERTIES.syncBudgetMs,
  maxOutputChars: COMMON_RUN_PROPERTIES.maxOutputChars,
};

const CONVERSATION_PROPERTIES = {
  conversationId: {
    type: "string",
    description:
      "Explicit conversation ID to resume via --conversation (strongly preferred over continueLast, especially in parallel workflows).",
  },
  conversation: {
    type: "string",
    description: "Alias for conversationId (--conversation).",
  },
};

const CONTINUE_LAST_PROPERTIES = {
  continueLast: {
    type: "boolean",
    description:
      "Continue the most recent conversation via --continue (mutually exclusive with conversationId; blocked during concurrent activity unless allowAmbiguousContinue=true).",
  },
  allowAmbiguousContinue: {
    type: "boolean",
    description:
      "Explicit opt-in to allow continueLast even when other runs, jobs, or warm sessions are active (default false).",
  },
};

function buildCompactStructuredSummary(structuredOutput) {
  if (structuredOutput && typeof structuredOutput.summary === "string" && structuredOutput.summary.trim()) {
    const text = structuredOutput.summary.trim();
    return text.length > 240 ? `${text.slice(0, 237)}...` : text;
  }
  return "Structured output returned in structuredOutput.";
}

/**
 * 并行场景护栏：防止在多任务并发时使用歧义的 continueLast 续接到非预期会话。
 */
function guardAmbiguousContinue(runtime, args, willUseContinueLast) {
  if (!willUseContinueLast) return [];
  const allowAmbiguous = assertOptionalBoolean(args.allowAmbiguousContinue, "allowAmbiguousContinue") === true;

  if (runtime.hasConcurrentActivity() && !allowAmbiguous) {
    throw new Error(
      "Ambiguous continueLast (--continue) is blocked while other agy runs, background jobs, or warm sessions are active. " +
        "Pass an explicit conversationId to avoid cross-session mix-ups (or set allowAmbiguousContinue=true to override)."
    );
  }

  return [
    "Used implicit --continue (continueLast). For reliable multi-task isolation, pass the returned conversationId explicitly on follow-up calls.",
  ];
}

/**
 * 构建单个同步 `agy -p --output-format json` 调用并解析统一元信息与结构化结果。
 * 当存在 structuredOutput 时：
 * - `structuredOutput` 作为唯一完整结构化结果字段；
 * - `response` 默认仅返回简短文本摘要（除非 `includeRawResponse: true`）；
 * - `jsonSchema` 默认省略（除非 `includeSchema: true`）。
 */
async function executeSinglePrintAttempt({
  runtime,
  prompt,
  rawParams,
  flagOptions,
  cwd,
  flagArgs,
  effectiveWithResolved,
  modelInfo,
  schemaObject,
  includeSchema,
  includeRawResponse,
  warnings,
  label,
  correlationId,
  signal,
}) {
  const { config, limiter } = runtime;
  const transport = preparePromptTransport(prompt, "json", flagArgs);
  const startedWallMs = Date.now();

  return limiter.run(async () => {
    const schemaMaterialized = materializeLargeJsonSchema(transport.cliArgs, config.logDir);
    let proc;
    try {
      proc = await runAgyCommand(config.agyBin, schemaMaterialized.args, {
        cwd,
        signal,
        stdinText: transport.stdinText,
      });
    } finally {
      schemaMaterialized.cleanup();
    }

    const parsed = parseJsonEnvelope(proc.stdout);
    const wallDurationMs = Math.max(0, Date.now() - startedWallMs);
    const fallbackSeconds = Number((proc.durationMs / 1000).toFixed(3));
    const executionSeconds = parsed?.duration_seconds ?? fallbackSeconds;
    const stderrText = proc.stderr.trim();

    const orchestrationEnabled = config.allowOrchestration !== false;

    if (!parsed) {
      const cliFailure =
        proc.exitCode !== 0
          ? classifyCliFailure({
              exitCode: proc.exitCode,
              cliStatus: null,
              errorText: proc.stdout,
              stderr: stderrText,
              orchestrationEnabled,
            })
          : null;
      const gateFailure =
        proc.exitCode === 0 && effectiveWithResolved.hasJsonSchema
          ? enforceStructuredOutputGate({
              structuredOutput: undefined,
              rawResponse: proc.stdout,
              schema: schemaObject,
              exitCode: proc.exitCode,
              cliStatus: null,
              stderr: stderrText,
              orchestrationEnabled,
            })
          : null;
      const failureMeta =
        gateFailure && !gateFailure.ok
          ? {
              errorCode: gateFailure.errorCode,
              retryable: gateFailure.retryable,
              permissionDenied: gateFailure.permissionDenied === true,
              ...(gateFailure.deniedPermission ? { deniedPermission: gateFailure.deniedPermission } : {}),
              ...(gateFailure.recommendedAction ? { recommendedAction: gateFailure.recommendedAction } : {}),
              rawExitCode: proc.exitCode,
              rawStatus: null,
              stderrSummary: gateFailure.stderrSummary,
            }
          : cliFailure
            ? {
                errorCode: cliFailure.errorCode,
                retryable: cliFailure.retryable,
                permissionDenied: cliFailure.permissionDenied,
                ...(cliFailure.deniedPermission ? { deniedPermission: cliFailure.deniedPermission } : {}),
                recommendedAction: cliFailure.recommendedAction,
                rawExitCode: proc.exitCode,
                rawStatus: null,
                stderrSummary: cliFailure.stderrSummary,
              }
            : null;

      return {
        gateResult: gateFailure,
        envelope: {
          label,
          correlationId,
          requestedModel: modelInfo.requestedModel,
          resolvedModel: modelInfo.resolvedModel,
          resolvedModelLabel: modelInfo.resolvedModelLabel,
          resolvedEffort: modelInfo.resolvedEffort,
          conversationId: "",
          status: effectiveWithResolved.hasJsonSchema || proc.exitCode !== 0 ? "ERROR" : "SUCCESS",
          ...(failureMeta ?? {}),
          response: proc.stdout,
          error:
            gateFailure && !gateFailure.ok
              ? gateFailure.message
              : proc.exitCode !== 0
                ? stderrText || `agy exited with code ${proc.exitCode} without valid JSON output`
                : "agy did not return a JSON envelope; returning raw stdout",
          duration: fallbackSeconds,
          executionSeconds: fallbackSeconds,
          wallDurationMs,
          numTurns: null,
          usage: null,
          exitCode: proc.exitCode,
          effective: effectiveWithResolved,
          ...(warnings.length > 0 ? { warnings } : {}),
          stderr: stderrText || undefined,
        },
      };
    }

    const cliStatus = parsed.status ?? (proc.exitCode === 0 ? "SUCCESS" : "ERROR");
    const rawResponse = parsed.response ?? "";
    const hasCliError = cliStatus !== "SUCCESS" || proc.exitCode !== 0;

    let gateResult = { ok: true, structuredOutput: parsed.structured_output };
    if (effectiveWithResolved.hasJsonSchema && !hasCliError) {
      gateResult = enforceStructuredOutputGate({
        structuredOutput: parsed.structured_output,
        rawResponse,
        schema: schemaObject,
        exitCode: proc.exitCode,
        cliStatus,
        stderr: stderrText,
        orchestrationEnabled,
      });
    }

    const cliFailure = hasCliError
      ? classifyCliFailure({
          exitCode: proc.exitCode,
          cliStatus,
          errorText: parsed.error ?? rawResponse,
          stderr: stderrText,
          orchestrationEnabled,
        })
      : null;

    const structuredOutput = gateResult.ok ? gateResult.structuredOutput : undefined;
    const hasStructured = structuredOutput !== undefined;
    const responseText =
      hasStructured && !includeRawResponse
        ? buildCompactStructuredSummary(structuredOutput)
        : rawResponse;

    const finalStatus = hasCliError || !gateResult.ok ? "ERROR" : cliStatus;
    const finalError = !gateResult.ok
      ? gateResult.message
      : parsed.error ?? (proc.exitCode !== 0 ? stderrText || `agy exited with code ${proc.exitCode}` : undefined);

    return {
      gateResult,
      envelope: {
        label,
        correlationId,
        requestedModel: modelInfo.requestedModel,
        resolvedModel: modelInfo.resolvedModel,
        resolvedModelLabel: modelInfo.resolvedModelLabel,
        resolvedEffort: modelInfo.resolvedEffort,
        conversationId: parsed.conversation_id ?? "",
        status: finalStatus,
        ...(!gateResult.ok
          ? {
              errorCode: gateResult.errorCode,
              retryable: gateResult.retryable,
              permissionDenied: gateResult.permissionDenied === true,
              ...(gateResult.deniedPermission ? { deniedPermission: gateResult.deniedPermission } : {}),
              ...(gateResult.recommendedAction ? { recommendedAction: gateResult.recommendedAction } : {}),
              rawExitCode: proc.exitCode,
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
                rawExitCode: proc.exitCode,
                rawStatus: cliStatus,
                stderrSummary: cliFailure.stderrSummary,
              }
            : {}),
        response: responseText,
        ...(hasStructured ? { structuredOutput } : {}),
        ...(includeSchema && parsed.json_schema ? { jsonSchema: parsed.json_schema } : {}),
        error: finalError,
        duration: executionSeconds,
        executionSeconds,
        wallDurationMs,
        numTurns: parsed.num_turns ?? null,
        usage: parsed.usage ?? null,
        exitCode: proc.exitCode,
        effective: effectiveWithResolved,
        ...(warnings.length > 0 ? { warnings } : {}),
        stderr: stderrText || undefined,
      },
    };
  }, signal, "run");
}

class SyncBudgetError extends Error {
  constructor(budgetMs, orchestrationEnabled = true) {
    const asyncHint = orchestrationEnabled
      ? "`job_start` (background job) or `orch_start` (supervised orchestration)"
      : "`job_start` (background job)";
    super(
      `Synchronous execution exceeded syncBudgetMs (${budgetMs}ms). Switch to ${asyncHint} for long-running planning/tasks.`
    );
    this.name = "SyncBudgetError";
    this.budgetMs = budgetMs;
  }
}

/**
 * 构建单个同步 `agy -p --output-format json` 调用并解析统一元信息与结构化结果。
 * v0.7.0 起：
 * - 统一生成并追踪 `runId`（外层超时后仍可通过 `status({ runId })` 反查内部最终状态）；
 * - 权限自动拒绝（COMMAND_PERMISSION_AUTO_DENIED / TOOL_PERMISSION_AUTO_DENIED）标记 retryable=false，默认不重试；
 * - 仅当配置 allowDegradedOnPermissionDenied=true 时执行一次无工具降级并明确标注 degraded=true；
 * - 仅对临时性空结果 / Schema 无效在 syncBudgetMs 剩余充足时执行最多 1 次安全重试。
 */
async function executePrintJson(runtime, prompt, rawParams, flagOptions, prefix, signal) {
  const { config, modelResolver, runTracker } = runtime;
  const maxOutputChars =
    assertOptionalInt(rawParams.maxOutputChars, "maxOutputChars", 512, 500_000) ??
    config.maxOutputChars;
  const syncBudgetMs =
    assertOptionalInt(rawParams.syncBudgetMs, "syncBudgetMs", 500, 3_600_000) ??
    config.defaultSyncBudgetMs;
  const allowDegradedOnPermissionDenied =
    assertOptionalBoolean(rawParams.allowDegradedOnPermissionDenied, "allowDegradedOnPermissionDenied") ===
    true;
  const label = assertOptionalString(rawParams.label, "label", 128) ?? null;
  const correlationId = assertOptionalString(rawParams.correlationId, "correlationId", 128) ?? null;
  const includeSchema = assertOptionalBoolean(rawParams.includeSchema, "includeSchema") === true;
  const includeRawResponse =
    assertOptionalBoolean(rawParams.includeRawResponse, "includeRawResponse") === true;

  const { cwd, args: flagArgs, effective } = buildAgyFlags(rawParams, config, flagOptions);
  const warnings = guardAmbiguousContinue(runtime, rawParams, effective.continueLast);
  const orchestrationEnabled = config.allowOrchestration !== false;
  const asyncEntriesHint = orchestrationEnabled ? "`job_start` / `orch_start`" : "`job_start`";

  if (syncBudgetMs > 0 && rawParams.printTimeout !== undefined && rawParams.printTimeout !== "") {
    const ptMs = parseGoDurationMs(effective.printTimeout);
    if (ptMs !== null && ptMs > syncBudgetMs) {
      warnings.push(
        `Explicit printTimeout (${effective.printTimeout} = ${ptMs}ms) exceeds synchronous syncBudgetMs (${syncBudgetMs}ms); ` +
          `the synchronous call will still abort cleanly at ${syncBudgetMs}ms. For longer turns, raise syncBudgetMs or use ${asyncEntriesHint}.`
      );
    }
  }

  const schemaSource = flagOptions.forcedJsonSchema ?? rawParams.jsonSchema;
  const schemaObject = effective.hasJsonSchema ? resolveSchemaObject(schemaSource, cwd) : null;

  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : Object.assign(new Error("Operation aborted"), { name: "AbortError" });
  }

  const startedWallMs = Date.now();
  const toolName = prefix.replace(/^agy-/, "");
  const runId = runTracker
    ? runTracker.startRun({
        tool: toolName,
        label,
        correlationId,
        requestedModel: effective.model || null,
        syncBudgetMs,
      })
    : `run_${crypto.randomBytes(6).toString("hex")}`;

  const combinedController = new AbortController();
  let budgetTimedOut = false;
  let budgetTimer = null;
  const onExternalAbort = () => {
    combinedController.abort(signal.reason);
  };
  if (signal) {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  if (syncBudgetMs > 0) {
    budgetTimer = setTimeout(() => {
      budgetTimedOut = true;
      combinedController.abort(new SyncBudgetError(syncBudgetMs, orchestrationEnabled));
    }, syncBudgetMs);
    budgetTimer.unref?.();
  }

  let modelInfo = null;
  let effectiveWithResolved = { ...effective, syncBudgetMs };
  let firstAttempt = null;
  let trackedFirstFailure = null;
  let trackedRetryAttempt = 0;

  try {
    modelInfo = await modelResolver.resolve({
      cwd,
      requestedModel: effective.model,
      requestedEffort: effective.effort,
      signal: combinedController.signal,
    });
    effectiveWithResolved = {
      ...applyResolvedModelToEffective(effective, modelInfo),
      syncBudgetMs,
    };
    if (runTracker) {
      const rec = runTracker.runs.get(runId);
      if (rec) {
        rec.requestedModel = modelInfo.requestedModel;
        rec.resolvedModel = modelInfo.resolvedModel;
        rec.resolvedEffort = modelInfo.resolvedEffort;
      }
    }

    const toolKind = prefix === "agy-plan" ? "plan" : prefix === "agy-review" ? "review" : "structured";

    firstAttempt = await executeSinglePrintAttempt({
      runtime,
      prompt,
      rawParams,
      flagOptions,
      cwd,
      flagArgs,
      effectiveWithResolved,
      modelInfo,
      schemaObject,
      includeSchema,
      includeRawResponse,
      warnings,
      label,
      correlationId,
      signal: combinedController.signal,
    });

    let finalEnvelope = {
      ...firstAttempt.envelope,
      runId,
    };

    if (
      effectiveWithResolved.hasJsonSchema &&
      firstAttempt.gateResult &&
      !firstAttempt.gateResult.ok
    ) {
      const gate = firstAttempt.gateResult;
      const firstFailure = {
        errorCode: gate.errorCode,
        retryable: gate.retryable,
        permissionDenied: gate.permissionDenied === true,
        ...(gate.deniedPermission ? { deniedPermission: gate.deniedPermission } : {}),
        message: gate.message,
        rawExitCode: firstAttempt.envelope.exitCode,
        rawStatus: firstAttempt.envelope.rawStatus ?? null,
        stderrSummary: gate.stderrSummary,
        validationErrors: gate.validationErrors ?? [],
      };
      trackedFirstFailure = firstFailure;

      const elapsedMs = Date.now() - startedWallMs;
      const remainingMs = syncBudgetMs > 0 ? syncBudgetMs - elapsedMs : Number.POSITIVE_INFINITY;
      const minRetryReserveMs = syncBudgetMs > 0 ? Math.min(10_000, Math.floor(syncBudgetMs * 0.35)) : 0;

      if (gate.permissionDenied) {
        // 确定性权限自动拒绝：默认绝不无效重试，仅在调用方显式请求时执行单次带假设降级
        if (!allowDegradedOnPermissionDenied) {
          finalEnvelope = {
            ...finalEnvelope,
            retryAttempt: 0,
            retryable: false,
          };
        } else if (remainingMs < minRetryReserveMs) {
          finalEnvelope = {
            ...finalEnvelope,
            retryAttempt: 0,
            retryable: false,
            retrySkippedReason: "insufficient_sync_budget",
            remainingBudgetMs: Math.max(0, remainingMs),
          };
        } else {
          trackedRetryAttempt = 1;
          const degradedPrompt = buildDegradedFallbackPrompt(prompt, gate, toolKind);
          const degradedAttempt = await executeSinglePrintAttempt({
            runtime,
            prompt: degradedPrompt,
            rawParams,
            flagOptions,
            cwd,
            flagArgs,
            effectiveWithResolved,
            modelInfo,
            schemaObject,
            includeSchema,
            includeRawResponse,
            warnings,
            label,
            correlationId,
            signal: combinedController.signal,
          });
          if (degradedAttempt.envelope.status === "SUCCESS" && degradedAttempt.gateResult?.ok) {
            finalEnvelope = {
              ...degradedAttempt.envelope,
              runId,
              degraded: true,
              degradedReason: firstFailure.errorCode,
              limitations: [
                "Synthesized without local command/file inspection because headless mode auto-denied interactive permissions; inspect `assumptions` and `openQuestions` before executing.",
              ],
              retryAttempt: 1,
              recoveredFrom: firstFailure.errorCode,
              firstFailure,
            };
          } else {
            finalEnvelope = {
              ...degradedAttempt.envelope,
              runId,
              status: "ERROR",
              retryable: false,
              retryAttempt: 1,
              firstFailure,
            };
          }
        }
      } else if (gate.retryable === true && firstAttempt.envelope.exitCode === 0) {
        // 非权限类临时空结果或 Schema 无效：在总时间预算充足时执行最多 1 次安全重试
        if (remainingMs < minRetryReserveMs) {
          finalEnvelope = {
            ...finalEnvelope,
            retryAttempt: 0,
            retryable: false,
            retrySkippedReason: "insufficient_sync_budget",
            remainingBudgetMs: Math.max(0, remainingMs),
            recommendedAction: `Initial attempt exhausted most of syncBudgetMs leaving insufficient budget for a safe retry. Use ${asyncEntriesHint} or raise \`syncBudgetMs\`.`,
          };
        } else {
          trackedRetryAttempt = 1;
          const retryPrompt = buildStructuredSafeRetryPrompt(prompt, gate, toolKind);
          const secondAttempt = await executeSinglePrintAttempt({
            runtime,
            prompt: retryPrompt,
            rawParams,
            flagOptions,
            cwd,
            flagArgs,
            effectiveWithResolved,
            modelInfo,
            schemaObject,
            includeSchema,
            includeRawResponse,
            warnings,
            label,
            correlationId,
            signal: combinedController.signal,
          });

          if (secondAttempt.envelope.status === "SUCCESS" && secondAttempt.gateResult?.ok) {
            finalEnvelope = {
              ...secondAttempt.envelope,
              runId,
              retryAttempt: 1,
              recoveredFrom: firstFailure.errorCode,
              firstFailure,
            };
          } else {
            finalEnvelope = {
              ...secondAttempt.envelope,
              runId,
              status: "ERROR",
              retryable: false,
              retryAttempt: 1,
              firstFailure,
            };
          }
        }
      }
    }

    const totalWallMs = Math.max(0, Date.now() - startedWallMs);
    finalEnvelope = {
      ...finalEnvelope,
      ...(finalEnvelope.status === "ERROR" ? { retryAttempt: finalEnvelope.retryAttempt ?? 0 } : {}),
      runId,
      wallDurationMs: totalWallMs,
    };

    runTracker?.finishRun(runId, {
      status: finalEnvelope.status,
      conversationId: finalEnvelope.conversationId ?? "",
      errorCode: finalEnvelope.errorCode ?? null,
      retryable: finalEnvelope.retryable ?? false,
      retryAttempt: finalEnvelope.retryAttempt ?? 0,
      degraded: finalEnvelope.degraded === true,
      exitCode: finalEnvelope.exitCode ?? null,
      wallDurationMs: totalWallMs,
      error: finalEnvelope.error ?? null,
      stderrSummary: finalEnvelope.stderrSummary ?? null,
    });

    return sanitizeEnvelopeOutput(finalEnvelope, {
      logDir: config.logDir,
      prefix,
      maxChars: maxOutputChars,
    });
  } catch (err) {
    const totalWallMs = Math.max(0, Date.now() - startedWallMs);
    if (!signal?.aborted && (budgetTimedOut || err instanceof SyncBudgetError)) {
      const budgetMessage =
        err instanceof SyncBudgetError
          ? err.message
          : new SyncBudgetError(syncBudgetMs, orchestrationEnabled).message;
      const budgetEnvelope = {
        runId,
        label,
        correlationId,
        requestedModel: modelInfo?.requestedModel ?? (effective.model || null),
        resolvedModel: modelInfo?.resolvedModel ?? (effective.model || null),
        resolvedModelLabel: modelInfo?.resolvedModelLabel ?? null,
        resolvedEffort: modelInfo?.resolvedEffort ?? (effective.effort || null),
        conversationId: firstAttempt?.envelope?.conversationId ?? "",
        status: "ERROR",
        errorCode: "SYNC_BUDGET_EXCEEDED",
        retryable: false,
        budgetExceeded: true,
        syncBudgetMs,
        retryAttempt: trackedRetryAttempt,
        ...(trackedFirstFailure ? { firstFailure: trackedFirstFailure } : {}),
        response: "",
        error: budgetMessage,
        recommendedAction:
          `Query \`status({ runId: "${runId}" })\` to verify zero residual active processes and see captured diagnostics, ` +
          `or move long-running planning to ${asyncEntriesHint}.`,
        duration: Number((totalWallMs / 1000).toFixed(3)),
        executionSeconds: Number((totalWallMs / 1000).toFixed(3)),
        wallDurationMs: totalWallMs,
        numTurns: null,
        usage: null,
        exitCode: null,
        effective: effectiveWithResolved,
        ...(warnings.length > 0 ? { warnings } : {}),
      };

      runTracker?.finishRun(runId, {
        status: "ERROR",
        conversationId: budgetEnvelope.conversationId,
        errorCode: "SYNC_BUDGET_EXCEEDED",
        retryable: false,
        retryAttempt: trackedRetryAttempt,
        degraded: false,
        exitCode: null,
        wallDurationMs: totalWallMs,
        error: budgetMessage,
        stderrSummary: trackedFirstFailure?.stderrSummary ?? null,
      });

      return sanitizeEnvelopeOutput(budgetEnvelope, {
        logDir: config.logDir,
        prefix,
        maxChars: maxOutputChars,
      });
    }

    runTracker?.finishRun(runId, {
      status: signal?.aborted ? "CANCELED" : "ERROR",
      errorCode: signal?.aborted ? "ABORTED" : "EXECUTION_ERROR",
      retryable: false,
      retryAttempt: trackedRetryAttempt,
      wallDurationMs: totalWallMs,
      error: err?.message ?? String(err),
    });
    throw err;
  } finally {
    if (budgetTimer) {
      clearTimeout(budgetTimer);
      budgetTimer = null;
    }
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * 构建 12 个符合 Magpie Tools 规范的工具集合。
 */
export function createTools(runtime) {
  const { config, limiter, modelResolver, sessionManager, jobManager, orchestrationManager, runTracker } =
    runtime;

  const baseTools = {
    // 1. run
    run: {
      description:
        "Run a single headless Antigravity CLI turn via official `agy -p --output-format json`. " +
        "Always returns requestedModel, resolvedModel, resolvedEffort, conversationId, executionSeconds, wallDurationMs, usage, and optional label/correlationId. " +
        "Supports --conversation, --continue (prefer explicit conversationId in parallel workflows), --model, --effort, --agent, --mode, --add-dir, --sandbox (on by default), " +
        "--json-schema (returned once in structuredOutput; jsonSchema omitted unless includeSchema=true), --disable-slash-commands, and --print-timeout.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: {
          prompt: {
            type: "string",
            description: "Prompt sent to official `agy -p` (automatically routed via stdin when large or dash-prefixed).",
          },
          ...CONVERSATION_PROPERTIES,
          ...CONTINUE_LAST_PROPERTIES,
          ...COMMON_RUN_PROPERTIES,
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        const prompt = assertNonEmptyString(args.prompt, "prompt");
        return executePrintJson(
          runtime,
          prompt,
          args,
          { allowPrintTimeout: true, allowContinueFlags: true },
          "agy-run",
          ctx.abort
        );
      },
    },

    // 2. continue
    continue: {
      description:
        "Continue an existing Antigravity CLI conversation via official `agy -p --output-format json`. " +
        "Strongly prefer passing explicit `conversationId` (--conversation) to prevent cross-session mix-ups in parallel workflows; " +
        "omitting it falls back to --continue only when no other runs/sessions/jobs are active.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: {
          prompt: {
            type: "string",
            description: "Follow-up prompt for the continued conversation.",
          },
          ...CONVERSATION_PROPERTIES,
          allowAmbiguousContinue: CONTINUE_LAST_PROPERTIES.allowAmbiguousContinue,
          ...COMMON_RUN_PROPERTIES,
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        const prompt = assertNonEmptyString(args.prompt, "prompt");
        return executePrintJson(
          runtime,
          prompt,
          args,
          {
            allowPrintTimeout: true,
            allowContinueFlags: true,
            requireContinueOrConversation: true,
          },
          "agy-continue",
          ctx.abort
        );
      },
    },

    // 3. plan
    plan: {
      description:
        "Read-only architectural and implementation planning via official `agy -p --mode plan --sandbox --output-format json --json-schema`. " +
        "Synchronous path enforces defaultSyncBudgetMs (45000ms) suited for short plans; for complex codebases, large diffs, or high effort, prefer background `job_start` (with mode='plan', sandbox=true, jsonSchema). " +
        "Always enforces read-only plan mode and sandbox, forbids --dangerously-skip-permissions, builds a standardized 6-section context handoff, and returns the full plan once in `structuredOutput`.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["task"],
        properties: {
          task: {
            type: "string",
            description: "Goal or engineering task to design an implementation plan for.",
          },
          background: {
            type: "string",
            description: "Background context, architecture overview, or symptoms (merged with context).",
          },
          context: {
            type: "string",
            description: "Alias/additional background context.",
          },
          files: {
            type: "array",
            items: { type: "string" },
            description: "Relevant files or directories to inspect.",
          },
          diff: {
            type: "string",
            description: "Optional unified diff/patch relevant to the planning task.",
          },
          knownConclusions: {
            type: "array",
            items: { type: "string" },
            description: "Facts, root causes, or decisions already verified by the caller (injected into section 4 of the handoff prompt).",
          },
          constraints: {
            type: "array",
            items: { type: "string" },
            description: "Technical, compatibility, security, or scope constraints.",
          },
          acceptanceCriteria: {
            type: "array",
            items: { type: "string" },
            description: "Explicit acceptance criteria or definition of done.",
          },
          focus: {
            type: "array",
            items: { type: "string" },
            description: "Specific risks, modules, or questions to focus on.",
          },
          allowDegradedOnPermissionDenied: {
            type: "boolean",
            description:
              "If headless agy CLI auto-denies interactive permissions (COMMAND_PERMISSION_AUTO_DENIED), opt in to a single assumption-labeled degraded fallback plan (sets degraded=true, never escalates permissions; default false).",
          },
          ...CONVERSATION_PROPERTIES,
          ...READONLY_COMMON_PROPERTIES,
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        const task = assertNonEmptyString(args.task, "task");
        const background = joinOptionalBlocks(
          assertOptionalLongText(args.background, "background", 100_000),
          assertOptionalLongText(args.context, "context", 100_000)
        );
        const files = validateStringList(args.files, "files");
        const diff = assertOptionalLongText(args.diff, "diff", 400_000);
        const knownConclusions = validateTextOrStringList(args.knownConclusions, "knownConclusions");
        const constraints = validateTextOrStringList(args.constraints, "constraints");
        const acceptanceCriteria = validateTextOrStringList(args.acceptanceCriteria, "acceptanceCriteria");
        const focus = validateTextOrStringList(args.focus, "focus");

        const { cwd, effective } = buildAgyFlags(args, config, {
          readOnlyPlan: true,
          allowPrintTimeout: true,
          allowContinueFlags: true,
          forcedJsonSchema: PLAN_JSON_SCHEMA,
        });

        const handoffInput = {
          task,
          background,
          cwd,
          addDirs: effective.addDirs,
          files,
          diff,
          knownConclusions,
          constraints,
          acceptanceCriteria,
          focus,
        };

        const prompt = buildPlanPrompt(handoffInput);
        const result = await executePrintJson(
          runtime,
          prompt,
          args,
          {
            readOnlyPlan: true,
            allowPrintTimeout: true,
            allowContinueFlags: true,
            forcedJsonSchema: PLAN_JSON_SCHEMA,
          },
          "agy-plan",
          ctx.abort
        );
        return {
          ...result,
          handoff: summarizeHandoffContext({ ...handoffInput, goal: task }),
        };
      },
    },

    // 4. review
    review: {
      description:
        "Independent second-opinion read-only code review via official `agy -p --mode plan --sandbox --output-format json --json-schema`. " +
        "Synchronous path enforces defaultSyncBudgetMs (45000ms) suited for concise reviews; for large diffs or high effort, prefer background `job_start` (with mode='plan', sandbox=true, jsonSchema). " +
        "Always enforces read-only plan mode and sandbox, forbids --dangerously-skip-permissions, uses a standardized 6-section handoff, " +
        "returns structured P0/P1/P2 findings once in `structuredOutput`, and attaches semantic `localVerification` (status: passed|partial|failed, countsVerified, pathsVerified). Caller MUST verify findings before editing code.",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          goal: {
            type: "string",
            description: "Review objective (what is being changed and why).",
          },
          target: {
            type: "string",
            description: "What to review (e.g. PR description, branch/commit range, module name).",
          },
          background: {
            type: "string",
            description: "Background context for independent review without caller chat history.",
          },
          context: {
            type: "string",
            description: "Additional background context (merged with background).",
          },
          diff: {
            type: "string",
            description: "Optional unified diff/patch text to review.",
          },
          files: {
            type: "array",
            items: { type: "string" },
            description: "Optional list of files or directories to inspect.",
          },
          knownConclusions: {
            type: "array",
            items: { type: "string" },
            description: "Known findings, prior test results, or confirmed facts (injected into section 4 of the handoff prompt).",
          },
          constraints: {
            type: "array",
            items: { type: "string" },
            description: "Non-negotiable constraints (compatibility, security, ToS, zero-dep).",
          },
          acceptanceCriteria: {
            type: "array",
            items: { type: "string" },
            description: "Acceptance criteria that the implementation must satisfy.",
          },
          focus: {
            type: "array",
            items: { type: "string" },
            description: "Specific areas to inspect closely (e.g. concurrency, security, error handling).",
          },
          ...CONVERSATION_PROPERTIES,
          ...READONLY_COMMON_PROPERTIES,
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        const goal = assertOptionalLongText(args.goal, "goal", 50_000);
        const target = assertOptionalLongText(args.target, "target", 50_000);
        const background = joinOptionalBlocks(
          assertOptionalLongText(args.background, "background", 100_000),
          assertOptionalLongText(args.context, "context", 100_000)
        );
        const diff = assertOptionalLongText(args.diff, "diff", 400_000);
        const files = validateStringList(args.files, "files");
        const knownConclusions = validateTextOrStringList(args.knownConclusions, "knownConclusions");
        const constraints = validateTextOrStringList(args.constraints, "constraints");
        const acceptanceCriteria = validateTextOrStringList(args.acceptanceCriteria, "acceptanceCriteria");
        const focus = validateTextOrStringList(args.focus, "focus");

        if (!goal && !target && !diff && (!files || files.length === 0)) {
          throw new Error("review requires at least one of: goal, target, diff, or files");
        }

        const { cwd, effective } = buildAgyFlags(args, config, {
          readOnlyPlan: true,
          allowPrintTimeout: true,
          allowContinueFlags: true,
          forcedJsonSchema: REVIEW_JSON_SCHEMA,
        });

        const combinedGoal = joinOptionalBlocks(goal, target);
        const handoffInput = {
          goal: combinedGoal,
          target,
          background,
          cwd,
          addDirs: effective.addDirs,
          files,
          diff,
          knownConclusions,
          constraints,
          acceptanceCriteria,
          focus,
        };

        const prompt = buildReviewPrompt(handoffInput);
        const result = await executePrintJson(
          runtime,
          prompt,
          args,
          {
            readOnlyPlan: true,
            allowPrintTimeout: true,
            allowContinueFlags: true,
            forcedJsonSchema: REVIEW_JSON_SCHEMA,
          },
          "agy-review",
          ctx.abort
        );
        const reviewData = result.status === "SUCCESS" ? (result.structuredOutput ?? null) : null;
        const localVerification = reviewData
          ? verifyReviewResult(reviewData, {
              cwd,
              addDirs: effective.addDirs,
              diff: diff ?? "",
              hasDiff: Boolean(diff),
              files: files ?? [],
              hasFiles: Boolean(files && files.length > 0),
            })
          : null;
        return {
          ...result,
          handoff: summarizeHandoffContext(handoffInput),
          verificationRequired: true,
          secondOpinionNotice: SECOND_OPINION_NOTICE,
          localVerification,
        };
      },
    },

    // 5. session_open
    session_open: {
      description:
        "Open a persistent warm agy session backed by official `agy --input-format stream-json --output-format stream-json`. " +
        "Avoids repeated cold-start latency across multi-turn interactions, returns resolvedModel/resolvedEffort/conversationId, " +
        "supports optional label/correlationId for parallel tracking, and auto-closes when idle. Always call session_close when finished.",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          cwd: COMMON_RUN_PROPERTIES.cwd,
          ...CONVERSATION_PROPERTIES,
          ...CONTINUE_LAST_PROPERTIES,
          ...CORRELATION_PROPERTIES,
          model: COMMON_RUN_PROPERTIES.model,
          effort: COMMON_RUN_PROPERTIES.effort,
          agent: COMMON_RUN_PROPERTIES.agent,
          mode: COMMON_RUN_PROPERTIES.mode,
          addDirs: COMMON_RUN_PROPERTIES.addDirs,
          sandbox: COMMON_RUN_PROPERTIES.sandbox,
          jsonSchema: COMMON_RUN_PROPERTIES.jsonSchema,
          includeDebug: {
            type: "boolean",
            description: "Include verbose debug fields such as full init.tools list (default false).",
          },
          disableSlashCommands: COMMON_RUN_PROPERTIES.disableSlashCommands,
          dangerouslySkipPermissions: COMMON_RUN_PROPERTIES.dangerouslySkipPermissions,
          idleTimeoutMs: {
            type: "integer",
            minimum: 1000,
            maximum: 86400000,
            description: "Auto-close idle timeout in milliseconds (defaults to plugin sessionIdleTimeoutMs).",
          },
          initialPrompt: {
            type: "string",
            description: "Optional first prompt to send immediately after opening the warm session.",
          },
          turnTimeoutMs: {
            type: "integer",
            minimum: 1000,
            maximum: 3600000,
            description: "Optional timeout in milliseconds for initialPrompt.",
          },
          maxOutputChars: COMMON_RUN_PROPERTIES.maxOutputChars,
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        const warnings = guardAmbiguousContinue(
          runtime,
          args,
          args.continueLast === true && !(args.conversationId || args.conversation)
        );
        const opened = await sessionManager.open(args, ctx.abort);
        return warnings.length > 0 ? { ...opened, warnings } : opened;
      },
    },

    // 6. session_send
    session_send: {
      description:
        "Send a user prompt turn to an open warm session (`session_open`) and wait for the turn's terminal `result` event, " +
        "returning requestedModel, resolvedModel, resolvedEffort, conversationId, executionSeconds, wallDurationMs, per-turn usage, and cumulativeUsage.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["sessionId", "prompt"],
        properties: {
          sessionId: {
            type: "string",
            description: "Explicit sessionId returned by session_open.",
          },
          prompt: {
            type: "string",
            description: "Prompt text for this turn (CLI-handled slash commands like /model or /usage are rejected upfront to protect the session).",
          },
          timeoutMs: {
            type: "integer",
            minimum: 1000,
            maximum: 3600000,
            description: "Per-turn timeout in milliseconds (default 600000).",
          },
          maxOutputChars: COMMON_RUN_PROPERTIES.maxOutputChars,
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        return sessionManager.send(args, ctx.abort);
      },
    },

    // 7. session_close
    session_close: {
      description:
        "Gracefully close an open warm agy session by ending stdin and releasing its child process. " +
        "Call proactively after finishing multi-turn work to prevent cross-session mix-ups and free resources.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["sessionId"],
        properties: {
          sessionId: {
            type: "string",
            description: "Explicit sessionId returned by session_open.",
          },
        },
      },
      async execute(rawArgs) {
        const args = assertPlainObject(rawArgs);
        return sessionManager.close(args.sessionId, "user_closed");
      },
    },

    // 8. job_start
    job_start: {
      description:
        "Start an asynchronous background agy task via official `agy -p --output-format stream-json`. " +
        "Returns immediately with explicit jobId, resolvedModel/resolvedEffort, optional label/correlationId, timing fields (queueDurationMs/executionSeconds/wallDurationMs), and NDJSON logFile; " +
        "poll progress with `job_poll(jobId)` or stop with `job_cancel(jobId)`.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: {
          prompt: {
            type: "string",
            description: "Prompt for the long-running background agy task.",
          },
          includeDebug: {
            type: "boolean",
            description: "Include verbose debug fields such as full init.tools list (default false).",
          },
          ...CONVERSATION_PROPERTIES,
          ...CONTINUE_LAST_PROPERTIES,
          ...COMMON_RUN_PROPERTIES,
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        const warnings = guardAmbiguousContinue(
          runtime,
          args,
          args.continueLast === true && !(args.conversationId || args.conversation)
        );
        const started = await jobManager.start(args, ctx.abort);
        return warnings.length > 0 ? { ...started, warnings } : started;
      },
    },

    // 9. job_poll
    job_poll: {
      description:
        "Poll real-time step progress, incremental stream events, partial response preview, and terminal result " +
        "(with distinct queueDurationMs, executionSeconds, and wallDurationMs plus label/correlationId) for a background job started with `job_start`.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["jobId"],
        properties: {
          jobId: {
            type: "string",
            description: "Explicit jobId returned by job_start.",
          },
          waitMs: {
            type: "integer",
            minimum: 0,
            maximum: 30000,
            description: "Optional long-poll duration in ms to wait for new events or completion (0-30000).",
          },
          sinceEvent: {
            type: "integer",
            minimum: 0,
            description: "Only return stream events with seq > sinceEvent for incremental polling.",
          },
          includeSteps: {
            type: "boolean",
            description: "Include the step summary list (default true).",
          },
          includeEvents: {
            type: "boolean",
            description: "Include incremental event entries (default true).",
          },
          includePartialResponse: {
            type: "boolean",
            description: "Include streamed partial response preview while job is running (default true).",
          },
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        return jobManager.poll(args, ctx.abort);
      },
    },

    // 10. job_cancel
    job_cancel: {
      description: "Cancel a queued or running background job started with `job_start` using its explicit jobId.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["jobId"],
        properties: {
          jobId: {
            type: "string",
            description: "Explicit jobId returned by job_start.",
          },
        },
      },
      async execute(rawArgs) {
        const args = assertPlainObject(rawArgs);
        return jobManager.cancel(args);
      },
    },

    // 11. discover
    discover: {
      description:
        "Read-only discovery via official agy CLI subcommands: `agy models`, `agy agents`, `agy conversations list`, and `agy -p /usage --output-format json`. " +
        "Never reads OAuth tokens or credential files directly.",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          target: {
            type: "string",
            enum: ["all", "models", "agents", "conversations", "usage"],
            description: "Which discovery resource to query (default 'all').",
          },
          cwd: COMMON_RUN_PROPERTIES.cwd,
          limit: {
            type: "integer",
            minimum: 0,
            maximum: 200,
            description: "Conversation list limit passed to `agy conversations list --limit` (default 20; 0 for all).",
          },
          sort: {
            type: "string",
            enum: ["size", "age"],
            description: "Conversation sort order passed to `agy conversations list --sort` (default 'age').",
          },
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        const target = assertOptionalString(args.target, "target") ?? "all";
        if (!["all", "models", "agents", "conversations", "usage"].includes(target)) {
          throw new Error(`Invalid target '${target}'; expected one of: all, models, agents, conversations, usage`);
        }

        const cwd = resolveDirectory(args.cwd, config.defaultCwd, "cwd");
        const limit = assertOptionalInt(args.limit, "limit", 0, 200) ?? 20;
        const sort = assertOptionalString(args.sort, "sort") ?? "age";
        if (!["size", "age"].includes(sort)) {
          throw new Error("sort must be 'size' or 'age'");
        }

        const runOne = async (cliArgs) =>
          runAgyCommand(config.agyBin, cliArgs, {
            cwd,
            signal: ctx.abort,
            timeoutMs: config.commandTimeoutMs,
          });

        const result = { target, cwd };
        const want = (name) => target === "all" || target === name;
        const tasks = [];

        if (want("models")) {
          tasks.push(
            runOne(["models"]).then((proc) => {
              result.models = {
                ok: proc.exitCode === 0,
                items: parseModelsOutput(proc.stdout),
                error: proc.exitCode === 0 ? null : proc.stderr.trim() || `exit code ${proc.exitCode}`,
              };
            })
          );
        }

        if (want("agents")) {
          tasks.push(
            runOne(["agents"]).then((proc) => {
              result.agents = {
                ok: proc.exitCode === 0,
                items: parseAgentsOutput(proc.stdout),
                error: proc.exitCode === 0 ? null : proc.stderr.trim() || `exit code ${proc.exitCode}`,
              };
            })
          );
        }

        if (want("conversations")) {
          tasks.push(
            runOne(["conversations", "list", "--limit", String(limit), "--sort", sort]).then((proc) => {
              const parsed = parseConversationsOutput(proc.stdout);
              result.conversations = {
                ok: proc.exitCode === 0,
                ...parsed,
                error: proc.exitCode === 0 ? null : proc.stderr.trim() || `exit code ${proc.exitCode}`,
              };
            })
          );
        }

        if (want("usage")) {
          tasks.push(
            runOne(["-p", "/usage", "--output-format", "json"]).then(async (proc) => {
              if (proc.exitCode !== 0 && !parseJsonEnvelope(proc.stdout)) {
                const fallback = await runOne(["usage", "--json"]);
                const parsedFallback = parseUsageOutput(fallback.stdout);
                result.usage = {
                  ok: fallback.exitCode === 0,
                  ...parsedFallback,
                  error:
                    fallback.exitCode === 0
                      ? parsedFallback.error
                      : fallback.stderr.trim() || `exit code ${fallback.exitCode}`,
                };
                return;
              }
              const parsed = parseUsageOutput(proc.stdout);
              result.usage = {
                ok: proc.exitCode === 0,
                ...parsed,
                error:
                  proc.exitCode === 0
                    ? parsed.error
                    : parsed.error || proc.stderr.trim() || `exit code ${proc.exitCode}`,
              };
            })
          );
        }

        await Promise.all(tasks);
        return result;
      },
    },

    // 12. status
    status: {
      description:
        "Inspect local `agy --version`, resolved default model/effort, safety defaults, concurrency limiter usage, recent tracked runs (by runId/correlationId), active warm sessions, background jobs, and orchestration state.",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          cwd: COMMON_RUN_PROPERTIES.cwd,
          runId: {
            type: "string",
            description: "Optional runId to filter recent tracked synchronous runs.",
          },
          correlationId: {
            type: "string",
            description: "Optional correlationId to filter recent tracked synchronous runs.",
          },
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        const cwd = resolveDirectory(args.cwd, config.defaultCwd, "cwd");
        const filterRunId = assertOptionalString(args.runId, "runId", 128) ?? undefined;
        const filterCorrelationId = assertOptionalString(args.correlationId, "correlationId", 128) ?? undefined;
        let agyAvailable = false;
        let agyVersion = null;
        let agyError = null;
        let defaultModelInfo = null;

        try {
          const proc = await runAgyCommand(config.agyBin, ["--version"], {
            cwd,
            signal: ctx.abort,
            timeoutMs: Math.min(15_000, config.commandTimeoutMs),
          });
          if (proc.exitCode === 0) {
            agyAvailable = true;
            agyVersion = proc.stdout.trim() || proc.stderr.trim() || "unknown";
            defaultModelInfo = await modelResolver.resolve({
              cwd,
              requestedModel: config.defaultModel || null,
              requestedEffort: config.defaultEffort || null,
              signal: ctx.abort,
            });
          } else {
            agyError = proc.stderr.trim() || `agy --version exited with code ${proc.exitCode}`;
          }
        } catch (err) {
          agyError = err.message;
        }

        const exposedToolNames = Object.keys(runtime.tools ?? {});

        return {
          plugin: {
            name: runtime.pluginMeta?.name ?? "magpie-tools-agy",
            version: runtime.pluginMeta?.version ?? "0.8.0",
            toolCount: exposedToolNames.length,
            exposedTools: exposedToolNames,
            orchestrationToolsRegistered: Boolean(runtime.tools?.orch_start),
            reloadHint:
              "If your client/session tool list is missing newly added tools (e.g. orch_start), run `magpie plugin update` and reconnect the MCP server or start a new session to refresh tools/list.",
          },
          agy: {
            bin: config.agyBin,
            available: agyAvailable,
            version: agyVersion,
            defaultResolvedModel: defaultModelInfo?.resolvedModel ?? null,
            defaultResolvedModelLabel: defaultModelInfo?.resolvedModelLabel ?? null,
            defaultResolvedEffort: defaultModelInfo?.resolvedEffort ?? null,
            error: agyError,
          },
          compliance: {
            officialLocalCliOnly: true,
            modelProxy: false,
            readsOAuthTokens: false,
          },
          safety: {
            defaultSandbox: config.defaultSandbox,
            allowDangerousSkipPermissions: config.allowDangerousSkipPermissions,
            maxConcurrentRuns: config.maxConcurrentRuns,
            maxOutputChars: config.maxOutputChars,
            defaultPrintTimeout: config.defaultPrintTimeout,
            defaultSyncBudgetMs: config.defaultSyncBudgetMs,
            logDir: config.logDir,
          },
          concurrency: limiter.snapshot(),
          recentRuns: runTracker
            ? runTracker.snapshot({ runId: filterRunId, correlationId: filterCorrelationId })
            : { activeCount: 0, retainedCount: 0, runs: [] },
          sessions: sessionManager.snapshot(),
          jobs: jobManager.snapshot(),
          orchestration: orchestrationManager.snapshot(),
        };
      },
    },
  };

  if (config.allowOrchestration === false) {
    return baseTools;
  }

  return {
    ...baseTools,

    // 13. orch_start
    orch_start: {
      description:
        "Start an isolated, opt-in v4 agy-orchestrated closed-loop workflow (`orch_start` -> `orch_report` -> `orch_control`). " +
        "Launches a dedicated read-only (`--mode plan --sandbox`) orchestrator warm session with strict JSON Schema output, persists contract/budget/intent to disk, and returns the first stage directive. Does NOT affect normal agy tools.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["goal"],
        properties: {
          goal: {
            type: "string",
            description: "Clear engineering objective for the orchestrated loop.",
          },
          background: {
            type: "string",
            description: "Optional self-contained background context.",
          },
          cwd: COMMON_RUN_PROPERTIES.cwd,
          addDirs: COMMON_RUN_PROPERTIES.addDirs,
          ...CORRELATION_PROPERTIES,
          model: COMMON_RUN_PROPERTIES.model,
          effort: COMMON_RUN_PROPERTIES.effort,
          agent: COMMON_RUN_PROPERTIES.agent,
          readOnly: {
            type: "boolean",
            description: "Lock the orchestration contract to read-only directives (defaults to true unless writableScope is provided).",
          },
          allowedPaths: {
            type: "array",
            items: { type: "string" },
            description: "Allowed directories/paths the executor may read or inspect.",
          },
          writableScope: {
            type: "array",
            items: { type: "string" },
            description: "Explicit directories/files the executor is allowed to modify (required if readOnly=false).",
          },
          forbiddenActions: {
            type: "array",
            items: { type: "string" },
            description: "Explicit forbidden actions/keywords that trigger policy blocking or approval.",
          },
          requireApprovalFor: {
            type: "array",
            items: { type: "string" },
            description: "Optional categories requiring explicit user approval.",
          },
          requireIndependentReview: {
            type: "boolean",
            description: "Require an independent review conversation before completing when workspace mutations occur (default true).",
          },
          constraints: {
            type: "array",
            items: { type: "string" },
            description: "Hard technical or safety constraints.",
          },
          acceptanceCriteria: {
            type: "array",
            items: { type: "string" },
            description: "Completion acceptance criteria.",
          },
          knownConclusions: {
            type: "array",
            items: { type: "string" },
            description: "Already-verified facts handed off to the orchestrator.",
          },
          maxPhases: {
            type: "integer",
            minimum: 1,
            maximum: 32,
            description: "Maximum orchestrator phases before automatic pause (default 6).",
          },
          maxTaskRetries: {
            type: "integer",
            minimum: 0,
            maximum: 10,
            description: "Maximum retries for the same taskId (default 2).",
          },
          maxNoProgressRounds: {
            type: "integer",
            minimum: 1,
            maximum: 10,
            description: "Stop after N consecutive no-progress or repeated-directive rounds (default 2).",
          },
          maxTotalTokens: {
            type: "integer",
            minimum: 1000,
            maximum: 10000000,
            description: "Optional token budget ceiling across orchestrator turns.",
          },
          maxDurationMs: {
            type: "integer",
            minimum: 5000,
            maximum: 86400000,
            description: "Optional wall-clock budget ceiling in milliseconds.",
          },
          maxExecutorSteps: {
            type: "integer",
            minimum: 1,
            maximum: 10000,
            description: "Optional cumulative executor step ceiling across stages before automatic pause.",
          },
          syncWaitMs: {
            type: "integer",
            minimum: 0,
            maximum: 300000,
            description: "Max ms to wait synchronously for orchestrator turn before returning state='advancing' while continuing in background (default 42000; 0 waits until completion).",
          },
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        return orchestrationManager.start(args, ctx.abort);
      },
    },

    // 14. orch_report
    orch_report: {
      description:
        "Submit a structured executor stage report (or independentReview gate verification) back to the active orchestration. " +
        "Enforces idempotency on (taskId, revision), updates recordedMutations/artifacts, checks budgets/loop-prevention, and fetches the next validated stage directive.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["orchestrationId"],
        properties: {
          orchestrationId: {
            type: "string",
            description: "Explicit orchestrationId returned by orch_start.",
          },
          taskId: {
            type: "string",
            description: "Task ID of the stage directive being reported (required for stage reports).",
          },
          revision: {
            type: "integer",
            minimum: 1,
            description: "Revision of the stage directive being reported (required for stage reports).",
          },
          status: {
            type: "string",
            enum: ["done", "partial", "blocked", "rejected"],
            description: "Stage execution outcome (required for stage reports).",
          },
          summary: {
            type: "string",
            description: "Concise structured summary of execution results or rejection reason.",
          },
          evidence: {
            type: "array",
            items: { type: "string" },
            description: "Observed code/runtime evidence supporting the report.",
          },
          artifacts: {
            type: "array",
            items: { type: "string" },
            description: "Stable references to diffs, test reports, or logs.",
          },
          verification: {
            type: "array",
            items: { type: "string" },
            description: "Actual verification commands/checks run and their outcomes.",
          },
          issues: {
            type: "array",
            items: { type: "string" },
            description: "Issues, blockers, or policy conflicts encountered.",
          },
          modifiedFiles: {
            type: "array",
            items: { type: "string" },
            description: "Workspace files modified during this stage.",
          },
          scopeObserved: {
            type: "boolean",
            description: "Whether execution stayed strictly inside declared scope (default true).",
          },
          stepsExecuted: {
            type: "integer",
            minimum: 0,
            maximum: 1000,
            description: "Number of executor steps executed during this stage (defaults to 1 when omitted).",
          },
          syncWaitMs: {
            type: "integer",
            minimum: 0,
            maximum: 300000,
            description: "Max ms to wait synchronously for orchestrator turn before returning state='advancing' while continuing in background (default 42000; 0 waits until completion).",
          },
          independentReview: {
            type: "object",
            additionalProperties: false,
            required: ["reviewConversationId", "verdict", "verifiedByExecutor", "summary"],
            description: "Submit independent review result when state='awaiting_independent_review'. Must NOT reuse the orchestrator conversationId.",
            properties: {
              reviewConversationId: {
                type: "string",
                description: "Conversation ID from an independent `review` invocation.",
              },
              reviewModel: {
                type: "string",
                description: "Model used for the independent review.",
              },
              verdict: {
                type: "string",
                enum: ["approve", "comment", "request_changes"],
                description: "Overall review verdict.",
              },
              p0Count: {
                type: "integer",
                minimum: 0,
                description: "Verified P0 count (default 0).",
              },
              p1Count: {
                type: "integer",
                minimum: 0,
                description: "Verified P1 count (default 0).",
              },
              p2Count: {
                type: "integer",
                minimum: 0,
                description: "Verified P2 count (default 0).",
              },
              verifiedByExecutor: {
                type: "boolean",
                description: "Confirm the executor locally verified review findings before reporting.",
              },
              summary: {
                type: "string",
                description: "Summary of independent review outcome.",
              },
            },
          },
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        return orchestrationManager.report(args, ctx.abort);
      },
    },

    // 15. orch_status
    orch_status: {
      description:
        "Inspect persistent orchestration state, active directive, approval gate, independent review status, budget consumption, and crash-reconciliation state. Supports optional waitMs long-polling when state='advancing'.",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          orchestrationId: {
            type: "string",
            description: "Optional orchestrationId. If omitted, lists active and persisted orchestrations.",
          },
          waitMs: {
            type: "integer",
            minimum: 0,
            maximum: 45000,
            description: "Optional long-poll wait in ms when orchestration is in state='advancing' (default 0).",
          },
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        return orchestrationManager.status(args, ctx.abort);
      },
    },

    // 16. orch_control
    orch_control: {
      description:
        "Control an orchestration lifecycle: pause, resume, approve, reject_approval, cancel, takeover, or reconcile after interruption/restart. " +
        "Cancel and takeover explicitly report rollbackPerformed=false and list recordedMutations.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["orchestrationId", "action"],
        properties: {
          orchestrationId: {
            type: "string",
            description: "Explicit orchestrationId.",
          },
          action: {
            type: "string",
            enum: ["pause", "resume", "approve", "reject_approval", "cancel", "takeover", "reconcile"],
            description: "Lifecycle control action.",
          },
          reason: {
            type: "string",
            description: "Optional reason or note recorded in the event log.",
          },
          approver: {
            type: "string",
            description: "Optional approver identity when action='approve' or 'reject_approval'.",
          },
          reconciliationOutcome: {
            type: "string",
            enum: ["completed", "not_executed", "partial"],
            description: "Required when action='reconcile': verified status of the interrupted in-flight task.",
          },
          modifiedFiles: {
            type: "array",
            items: { type: "string" },
            description: "Optional modified files discovered during reconciliation.",
          },
          extraPhases: {
            type: "integer",
            minimum: 1,
            maximum: 16,
            description: "Optional additional phases budget when resuming from budget_phases_exhausted.",
          },
          extraTaskRetries: {
            type: "integer",
            minimum: 1,
            maximum: 10,
            description: "Optional additional per-task retry budget when resuming from budget_task_retries_exhausted.",
          },
          extraExecutorSteps: {
            type: "integer",
            minimum: 1,
            maximum: 10000,
            description: "Optional additional executor steps budget when resuming from budget_executor_steps_exhausted.",
          },
          extraTokens: {
            type: "integer",
            minimum: 1000,
            maximum: 10000000,
            description: "Optional additional total token budget when resuming from budget_tokens_exhausted.",
          },
          extraDurationMs: {
            type: "integer",
            minimum: 5000,
            maximum: 86400000,
            description: "Optional additional wall-clock duration budget (ms) when resuming from budget_duration_exhausted.",
          },
          resetNoProgress: {
            type: "boolean",
            description: "Set true when resuming from no_progress_detected to reset noProgressStreak and repeatedDirectiveStreak.",
          },
          syncWaitMs: {
            type: "integer",
            minimum: 0,
            maximum: 300000,
            description: "Max ms to wait synchronously for resumed orchestrator turn before returning state='advancing' while continuing in background (default 42000; 0 waits until completion).",
          },
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        return orchestrationManager.control(args, ctx.abort);
      },
    },

    // 17. orch_events
    orch_events: {
      description:
        "Fetch bounded pagination events, stable artifact references, and recordedMutations for an orchestration.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["orchestrationId"],
        properties: {
          orchestrationId: {
            type: "string",
            description: "Explicit orchestrationId.",
          },
          sinceSeq: {
            type: "integer",
            minimum: 0,
            description: "Return events with seq > sinceSeq.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum events to return (default 50, max 200).",
          },
          includeEvidence: {
            type: "boolean",
            description:
              "Attach bounded, sanitized executor report evidence on executor_report_received events (default false).",
          },
        },
      },
      async execute(rawArgs) {
        const args = assertPlainObject(rawArgs);
        return orchestrationManager.events(args);
      },
    },
  };
}

function assertOptionalLongText(value, name, maxLength) {
  if (value === undefined || value === null || value === "") return undefined;
  return assertNonEmptyString(value, name, maxLength);
}

function joinOptionalBlocks(...blocks) {
  const parts = blocks.map((b) => (typeof b === "string" ? b.trim() : "")).filter(Boolean);
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function validateStringList(value, name) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be an array of strings`);
  }
  if (value.length > 200) {
    throw new Error(`${name} accepts at most 200 entries`);
  }
  return value.map((item, idx) => {
    const s = assertOptionalString(item, `${name}[${idx}]`, 1024);
    if (!s) throw new Error(`${name}[${idx}] must be a non-empty string`);
    return s;
  });
}

function validateTextOrStringList(value, name) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string") {
    return assertNonEmptyString(value, name, 50_000);
  }
  if (Array.isArray(value)) {
    if (value.length > 100) {
      throw new Error(`${name} accepts at most 100 items`);
    }
    return value.map((item, idx) => assertNonEmptyString(item, `${name}[${idx}]`, 10_000));
  }
  throw new Error(`${name} must be a string or an array of strings`);
}
