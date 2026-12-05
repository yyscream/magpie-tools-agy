import {
  parseAgentsOutput,
  parseConversationsOutput,
  parseJsonEnvelope,
  parseModelsOutput,
  parseUsageOutput,
  runAgyCommand,
} from "./agy-runner.mjs";
import { sanitizeEnvelopeOutput } from "./output.mjs";
import {
  buildPlanPrompt,
  buildReviewPrompt,
  PLAN_JSON_SCHEMA,
  REVIEW_JSON_SCHEMA,
} from "./schemas.mjs";
import {
  assertNonEmptyString,
  assertOptionalInt,
  assertOptionalString,
  assertPlainObject,
  buildAgyFlags,
  resolveDirectory,
} from "./validation.mjs";

// 共用的 agy 执行选项 JSON Schema 字段定义
const COMMON_RUN_PROPERTIES = {
  cwd: {
    type: "string",
    description: "Working directory for agy CLI execution (defaults to plugin workspace directory).",
  },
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
    oneOf: [{ type: "object" }, { type: "string" }],
    description: "Optional JSON Schema object, JSON string, primitive type name, or .json file path (--json-schema).",
  },
  disableSlashCommands: {
    type: "boolean",
    description: "Disable slash command and skill expansion in print mode (--disable-slash-commands).",
  },
  printTimeout: {
    type: "string",
    description: "Optional Go duration timeout for --print-timeout (e.g. '5m', '120s', '0s').",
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
  model: COMMON_RUN_PROPERTIES.model,
  effort: COMMON_RUN_PROPERTIES.effort,
  agent: COMMON_RUN_PROPERTIES.agent,
  addDirs: COMMON_RUN_PROPERTIES.addDirs,
  disableSlashCommands: COMMON_RUN_PROPERTIES.disableSlashCommands,
  printTimeout: COMMON_RUN_PROPERTIES.printTimeout,
  maxOutputChars: COMMON_RUN_PROPERTIES.maxOutputChars,
};

/**
 * 构建单个同步 `agy -p --output-format json` 调用并解析结构化结果。
 */
async function executePrintJson(runtime, prompt, rawParams, flagOptions, prefix, signal) {
  const { config, limiter } = runtime;
  const maxOutputChars =
    assertOptionalInt(rawParams.maxOutputChars, "maxOutputChars", 512, 500_000) ??
    config.maxOutputChars;

  const { cwd, args: flagArgs, effective } = buildAgyFlags(rawParams, config, flagOptions);
  const cliArgs = ["-p", prompt, "--output-format", "json", ...flagArgs];

  return limiter.run(async () => {
    const proc = await runAgyCommand(config.agyBin, cliArgs, {
      cwd,
      signal,
    });

    const parsed = parseJsonEnvelope(proc.stdout);
    const baseEnvelope = parsed
      ? {
          conversationId: parsed.conversation_id ?? "",
          status: parsed.status ?? (proc.exitCode === 0 ? "SUCCESS" : "ERROR"),
          response: parsed.response ?? "",
          structuredOutput: parsed.structured_output ?? undefined,
          jsonSchema: parsed.json_schema ?? undefined,
          error: parsed.error ?? (proc.exitCode !== 0 ? proc.stderr.trim() || `agy exited with code ${proc.exitCode}` : undefined),
          durationSeconds: parsed.duration_seconds ?? Number((proc.durationMs / 1000).toFixed(3)),
          numTurns: parsed.num_turns ?? null,
          usage: parsed.usage ?? null,
          exitCode: proc.exitCode,
          effective,
          stderr: proc.stderr.trim() || undefined,
        }
      : {
          conversationId: "",
          status: proc.exitCode === 0 ? "SUCCESS" : "ERROR",
          response: proc.stdout,
          error:
            proc.exitCode !== 0
              ? proc.stderr.trim() || `agy exited with code ${proc.exitCode} without valid JSON output`
              : "agy did not return a JSON envelope; returning raw stdout",
          durationSeconds: Number((proc.durationMs / 1000).toFixed(3)),
          numTurns: null,
          usage: null,
          exitCode: proc.exitCode,
          effective,
          stderr: proc.stderr.trim() || undefined,
        };

    return sanitizeEnvelopeOutput(baseEnvelope, {
      logDir: config.logDir,
      prefix,
      maxChars: maxOutputChars,
    });
  }, signal);
}

/**
 * 构建 12 个符合 Magpie Tools 规范的工具集合。
 */
export function createTools(runtime) {
  const { config, limiter, sessionManager, jobManager } = runtime;

  return {
    // 1. run
    run: {
      description:
        "Run a single headless Antigravity CLI turn via official `agy -p --output-format json`. " +
        "Supports --conversation, --continue, --model, --effort, --agent, --mode, --add-dir, --sandbox (on by default), " +
        "--json-schema, --disable-slash-commands, and --print-timeout. Oversized outputs are truncated and saved to a log file.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: {
          prompt: {
            type: "string",
            description: "Prompt sent to official `agy -p`.",
          },
          conversation: {
            type: "string",
            description: "Optional conversation ID to resume via --conversation.",
          },
          continueLast: {
            type: "boolean",
            description: "Continue the most recent conversation via --continue (mutually exclusive with conversation).",
          },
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
        "Pass `conversation` to resume a specific conversation ID (--conversation), or omit it to continue the most recent conversation (--continue).",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: {
          prompt: {
            type: "string",
            description: "Follow-up prompt for the continued conversation.",
          },
          conversation: {
            type: "string",
            description: "Optional conversation ID (--conversation). If omitted, --continue is used.",
          },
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
        "Always enforces read-only plan mode and sandbox, forbids --dangerously-skip-permissions, and returns a structured implementation plan.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["task"],
        properties: {
          task: {
            type: "string",
            description: "Goal or engineering task to design an implementation plan for.",
          },
          context: {
            type: "string",
            description: "Optional background context, symptoms, or design notes.",
          },
          constraints: {
            type: "string",
            description: "Optional constraints (compatibility, dependencies, security, deadline).",
          },
          files: {
            type: "array",
            items: { type: "string" },
            description: "Optional list of relevant files or directories to inspect.",
          },
          conversation: {
            type: "string",
            description: "Optional conversation ID to continue a prior planning thread.",
          },
          ...READONLY_COMMON_PROPERTIES,
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        const task = assertNonEmptyString(args.task, "task");
        const context = assertOptionalString(args.context, "context", 100_000);
        const constraints = assertOptionalString(args.constraints, "constraints", 20_000);
        const files = validateStringList(args.files, "files");

        const prompt = buildPlanPrompt({ task, context, constraints, files });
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
          plan: result.structuredOutput ?? null,
        };
      },
    },

    // 4. review
    review: {
      description:
        "Read-only code review via official `agy -p --mode plan --sandbox --output-format json --json-schema`. " +
        "Always enforces read-only plan mode and sandbox, forbids --dangerously-skip-permissions, and returns structured P0/P1/P2 findings.",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          target: {
            type: "string",
            description: "What to review (e.g. PR description, branch/commit range, module name, or question).",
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
          focus: {
            type: "string",
            description: "Optional focus areas (e.g. security, concurrency, error handling, ToS compliance).",
          },
          context: {
            type: "string",
            description: "Optional additional context or acceptance criteria.",
          },
          conversation: {
            type: "string",
            description: "Optional conversation ID to continue a prior review thread.",
          },
          ...READONLY_COMMON_PROPERTIES,
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        const target = assertOptionalString(args.target, "target", 50_000);
        const diff =
          args.diff === undefined || args.diff === ""
            ? undefined
            : assertNonEmptyString(args.diff, "diff", 400_000);
        const files = validateStringList(args.files, "files");
        const focus = assertOptionalString(args.focus, "focus", 10_000);
        const context = assertOptionalString(args.context, "context", 50_000);

        if (!target && !diff && (!files || files.length === 0)) {
          throw new Error("review requires at least one of: target, diff, or files");
        }

        const prompt = buildReviewPrompt({ target, diff, files, focus, context });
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
        return {
          ...result,
          review: result.structuredOutput ?? null,
        };
      },
    },

    // 5. session_open
    session_open: {
      description:
        "Open a persistent warm agy session backed by official `agy --input-format stream-json --output-format stream-json`. " +
        "Avoids repeated cold-start latency across multi-turn brain interactions and automatically closes when idle.",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          cwd: COMMON_RUN_PROPERTIES.cwd,
          conversation: {
            type: "string",
            description: "Optional existing conversation ID to attach to (--conversation).",
          },
          continueLast: {
            type: "boolean",
            description: "Continue the most recent conversation (--continue).",
          },
          model: COMMON_RUN_PROPERTIES.model,
          effort: COMMON_RUN_PROPERTIES.effort,
          agent: COMMON_RUN_PROPERTIES.agent,
          mode: COMMON_RUN_PROPERTIES.mode,
          addDirs: COMMON_RUN_PROPERTIES.addDirs,
          sandbox: COMMON_RUN_PROPERTIES.sandbox,
          jsonSchema: COMMON_RUN_PROPERTIES.jsonSchema,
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
        return sessionManager.open(args, ctx.abort);
      },
    },

    // 6. session_send
    session_send: {
      description:
        "Send a user prompt turn to an open warm session (`session_open`) and wait for the turn's terminal `result` event.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["sessionId", "prompt"],
        properties: {
          sessionId: {
            type: "string",
            description: "Session ID returned by session_open.",
          },
          prompt: {
            type: "string",
            description: "Prompt text for this turn (do not send CLI-handled slash commands like /model or /usage).",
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
        "Gracefully close an open warm agy session by ending stdin and releasing its child process.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["sessionId"],
        properties: {
          sessionId: {
            type: "string",
            description: "Session ID returned by session_open.",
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
        "Returns immediately with a jobId and NDJSON logFile; poll real-time step progress with `job_poll` or stop with `job_cancel`.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: {
          prompt: {
            type: "string",
            description: "Prompt for the long-running background agy task.",
          },
          conversation: {
            type: "string",
            description: "Optional conversation ID to resume (--conversation).",
          },
          continueLast: {
            type: "boolean",
            description: "Continue the most recent conversation (--continue).",
          },
          ...COMMON_RUN_PROPERTIES,
        },
      },
      async execute(rawArgs) {
        const args = assertPlainObject(rawArgs);
        return jobManager.start(args);
      },
    },

    // 9. job_poll
    job_poll: {
      description:
        "Poll real-time step progress, incremental stream events, partial response preview, and terminal result for a background job started with `job_start`.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["jobId"],
        properties: {
          jobId: {
            type: "string",
            description: "Job ID returned by job_start.",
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
      description: "Cancel a queued or running background job started with `job_start`.",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["jobId"],
        properties: {
          jobId: {
            type: "string",
            description: "Job ID returned by job_start.",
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
                // 兼容某些版本中仅提供独立 `agy usage --json` 子命令的情况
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
        "Inspect local `agy --version`, safety defaults, concurrency limiter usage, active warm sessions, background jobs, and log directory.",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          cwd: COMMON_RUN_PROPERTIES.cwd,
        },
      },
      async execute(rawArgs, ctx = {}) {
        const args = assertPlainObject(rawArgs);
        const cwd = resolveDirectory(args.cwd, config.defaultCwd, "cwd");
        let agyAvailable = false;
        let agyVersion = null;
        let agyError = null;

        try {
          const proc = await runAgyCommand(config.agyBin, ["--version"], {
            cwd,
            signal: ctx.abort,
            timeoutMs: Math.min(15_000, config.commandTimeoutMs),
          });
          if (proc.exitCode === 0) {
            agyAvailable = true;
            agyVersion = proc.stdout.trim() || proc.stderr.trim() || "unknown";
          } else {
            agyError = proc.stderr.trim() || `agy --version exited with code ${proc.exitCode}`;
          }
        } catch (err) {
          agyError = err.message;
        }

        return {
          agy: {
            bin: config.agyBin,
            available: agyAvailable,
            version: agyVersion,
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
            logDir: config.logDir,
          },
          concurrency: limiter.snapshot(),
          sessions: sessionManager.snapshot(),
          jobs: jobManager.snapshot(),
        };
      },
    },
  };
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
