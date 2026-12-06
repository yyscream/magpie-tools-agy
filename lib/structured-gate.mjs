import fs from "node:fs";
import path from "node:path";

const PRIMITIVE_TYPES = new Set(["string", "number", "integer", "boolean"]);

/**
 * 将字符串或对象形式的 jsonSchema 解析为可校验对象（若为文件路径则读取）。
 */
export function resolveSchemaObject(rawSchema, cwd) {
  if (!rawSchema) return null;
  if (typeof rawSchema === "object" && !Array.isArray(rawSchema)) {
    return rawSchema;
  }
  if (typeof rawSchema === "string") {
    const trimmed = rawSchema.trim();
    if (!trimmed) return null;
    if (PRIMITIVE_TYPES.has(trimmed)) {
      return { type: trimmed };
    }
    if (trimmed.startsWith("{")) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return null;
      }
    }
    if (cwd) {
      const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(cwd, trimmed);
      try {
        return JSON.parse(fs.readFileSync(candidate, "utf8"));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * 零依赖轻量级 JSON Schema 递归校验器。
 */
export function validateAgainstJsonSchema(value, schema, pathPrefix = "$") {
  const errors = [];
  if (!schema || typeof schema !== "object") return errors;

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.includes(value)) {
      errors.push(`${pathPrefix}: expected one of [${schema.enum.map((v) => JSON.stringify(v)).join(", ")}], got ${JSON.stringify(value)}`);
      return errors;
    }
  }

  if (schema.type) {
    if (schema.type === "object") {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        errors.push(`${pathPrefix}: expected object`);
        return errors;
      }
      if (Array.isArray(schema.required)) {
        for (const reqKey of schema.required) {
          if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
            errors.push(`${pathPrefix}.${reqKey}: missing required property`);
          }
        }
      }
      if (schema.properties && typeof schema.properties === "object") {
        for (const [k, propSchema] of Object.entries(schema.properties)) {
          if (Object.hasOwn(value, k) && value[k] !== undefined) {
            errors.push(...validateAgainstJsonSchema(value[k], propSchema, `${pathPrefix}.${k}`));
          }
        }
      }
      return errors;
    }

    if (schema.type === "array") {
      if (!Array.isArray(value)) {
        errors.push(`${pathPrefix}: expected array`);
        return errors;
      }
      if (schema.items && typeof schema.items === "object") {
        for (let i = 0; i < value.length; i += 1) {
          errors.push(...validateAgainstJsonSchema(value[i], schema.items, `${pathPrefix}[${i}]`));
        }
      }
      return errors;
    }

    if (schema.type === "string") {
      if (typeof value !== "string") {
        errors.push(`${pathPrefix}: expected string`);
      }
      return errors;
    }

    if (schema.type === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        errors.push(`${pathPrefix}: expected integer`);
        return errors;
      }
      if (typeof schema.minimum === "number" && value < schema.minimum) {
        errors.push(`${pathPrefix}: expected >= ${schema.minimum}, got ${value}`);
      }
      if (typeof schema.maximum === "number" && value > schema.maximum) {
        errors.push(`${pathPrefix}: expected <= ${schema.maximum}, got ${value}`);
      }
      return errors;
    }

    if (schema.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        errors.push(`${pathPrefix}: expected number`);
        return errors;
      }
      if (typeof schema.minimum === "number" && value < schema.minimum) {
        errors.push(`${pathPrefix}: expected >= ${schema.minimum}, got ${value}`);
      }
      if (typeof schema.maximum === "number" && value > schema.maximum) {
        errors.push(`${pathPrefix}: expected <= ${schema.maximum}, got ${value}`);
      }
      return errors;
    }

    if (schema.type === "boolean") {
      if (typeof value !== "boolean") {
        errors.push(`${pathPrefix}: expected boolean`);
      }
      return errors;
    }
  }

  return errors;
}

/**
 * 检测 stderr 中是否包含 headless 模式权限被自动拒绝导致空输出的诊断信息。
 * 严格区分“权限自动拒绝（确定性失败）”与“普通临时性空输出（可安全重试）”。
 */
export function detectHeadlessPermissionDenial(stderr) {
  const text = String(stderr ?? "").trim();
  if (!text) {
    return {
      detected: false,
      permissionDenied: false,
      permissionType: null,
      summary: "",
    };
  }

  const permTypeMatch = text.match(/required the\s+"([^"]+)"\s+permission/i);
  const extractedType = permTypeMatch ? permTypeMatch[1].trim().toLowerCase() : null;

  const permissionDenied =
    /auto-denied/i.test(text) ||
    /permission.*(?:denied|cannot prompt|required)/i.test(text) ||
    Boolean(permTypeMatch);

  const firstMeaningfulLine =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /auto-denied|permission|no output produced/i.test(l)) ??
    text.slice(0, 400);

  return {
    detected: permissionDenied,
    permissionDenied,
    permissionType: extractedType || (permissionDenied ? "command" : null),
    summary: firstMeaningfulLine.slice(0, 400),
  };
}

function buildPermissionDeniedRecommendation(permissionType, { orchestrationEnabled = true } = {}) {
  const perm = permissionType || "command";
  const asyncEntries = orchestrationEnabled ? "`job_start` or `orch_start`" : "`job_start`";
  const checkHint = orchestrationEnabled
    ? " Inspect `status` (`plugin.exposedTools`) if orchestration tools are not yet visible in your client."
    : "";
  return (
    `Headless agy CLI auto-denied the '${perm}' permission without retrying or escalating privileges. ` +
    `Inline key file excerpts or diffs directly into your prompt/context, pass \`allowDegradedOnPermissionDenied=true\` on \`plan\` for an assumption-labeled fallback plan, or use ${asyncEntries} for supervised workflows.${checkHint}`
  );
}

/**
 * 对底层 agy CLI 自身返回的非 0 退出码或 ERROR 状态进行显式分类，
 * 避免与 STRUCTURED_OUTPUT_MISSING / SYNC_BUDGET_EXCEEDED 共用模糊错误口径。
 */
export function classifyCliFailure({
  exitCode = null,
  cliStatus = null,
  errorText = "",
  stderr = "",
  orchestrationEnabled = true,
} = {}) {
  const combined = [errorText, stderr]
    .filter((s) => typeof s === "string" && s.trim() !== "")
    .join("\n")
    .trim();
  const denial = detectHeadlessPermissionDenial(combined);
  const stderrSummary = denial.summary || combined.slice(0, 400);

  const isPrintTimeout =
    /print timeout after/i.test(combined) ||
    /turn timed out/i.test(combined) ||
    (exitCode === 3 && /timeout/i.test(combined));

  if (isPrintTimeout) {
    const asyncHint = orchestrationEnabled ? "`job_start` or `orch_start`" : "`job_start`";
    return {
      errorCode: "PRINT_TIMEOUT",
      retryable: false,
      permissionDenied: false,
      deniedPermission: null,
      stderrSummary,
      recommendedAction:
        `agy CLI hit --print-timeout before completing the turn. Increase \`printTimeout\` (within \`syncBudgetMs\`) for short tasks, or switch to ${asyncHint} for complex planning/review.`,
    };
  }

  if (denial.permissionDenied) {
    const errorCode =
      denial.permissionType && denial.permissionType !== "command"
        ? "TOOL_PERMISSION_AUTO_DENIED"
        : "COMMAND_PERMISSION_AUTO_DENIED";
    return {
      errorCode,
      retryable: false,
      permissionDenied: true,
      deniedPermission: denial.permissionType ?? "command",
      stderrSummary,
      recommendedAction: buildPermissionDeniedRecommendation(denial.permissionType, {
        orchestrationEnabled,
      }),
    };
  }

  return {
    errorCode: "CLI_EXECUTION_ERROR",
    retryable: false,
    permissionDenied: false,
    deniedPermission: null,
    stderrSummary,
    recommendedAction:
      "Inspect `error`, `stderr`, and `rawExitCode` (or query `status({ runId })`) to diagnose the underlying agy CLI failure.",
  };
}

/**
 * 从 rawResponse 中尝试提取结构化 JSON 值（支持 ```json 围栏）。
 */
function tryParseJsonFromRawResponse(rawResponse) {
  if (typeof rawResponse !== "string") return undefined;
  const trimmed = rawResponse.trim();
  if (!trimmed) return undefined;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : trimmed).trim();
  if (!candidate) return undefined;
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

/**
 * 统一结构化结果完整性门禁：
 * 对所有声明了 `--json-schema` 的调用，防止出现 `exitCode=0 / status=SUCCESS` 但缺少或无效 `structuredOutput` 的假成功。
 */
export function enforceStructuredOutputGate({
  structuredOutput,
  rawResponse,
  schema,
  exitCode,
  cliStatus,
  stderr,
  orchestrationEnabled = true,
}) {
  const denial = detectHeadlessPermissionDenial(stderr);
  const stderrSummary = denial.summary || String(stderr ?? "").trim().slice(0, 400);

  let candidate = structuredOutput;
  if (candidate === undefined || candidate === null) {
    candidate = tryParseJsonFromRawResponse(rawResponse);
  }

  // 若是原始类型 schema 且无 JSON 解析值，也允许简单标量字符串非空
  if (
    (candidate === undefined || candidate === null) &&
    schema &&
    PRIMITIVE_TYPES.has(schema.type) &&
    typeof rawResponse === "string" &&
    rawResponse.trim() !== ""
  ) {
    if (schema.type === "string") candidate = rawResponse.trim();
  }

  const permissionErrorCode =
    denial.permissionType && denial.permissionType !== "command"
      ? "TOOL_PERMISSION_AUTO_DENIED"
      : "COMMAND_PERMISSION_AUTO_DENIED";

  if (candidate === undefined || candidate === null || candidate === "") {
    if (denial.permissionDenied) {
      return {
        ok: false,
        errorCode: permissionErrorCode,
        retryable: false,
        message: `Headless agy CLI produced no structured output because tool permission '${denial.permissionType ?? "command"}' was auto-denied (${denial.summary}).`,
        validationErrors: [],
        permissionDenied: true,
        deniedPermission: denial.permissionType ?? "command",
        recommendedAction: buildPermissionDeniedRecommendation(denial.permissionType, {
          orchestrationEnabled,
        }),
        stderrSummary,
      };
    }

    return {
      ok: false,
      errorCode: "STRUCTURED_OUTPUT_MISSING",
      retryable: true,
      message: `agy CLI exited (exitCode=${exitCode}, status=${cliStatus ?? "UNKNOWN"}) without producing structuredOutput.`,
      validationErrors: [],
      permissionDenied: false,
      stderrSummary,
    };
  }

  if (schema && typeof schema === "object") {
    if (schema.type === "object" && Object.keys(candidate).length === 0 && Array.isArray(schema.required) && schema.required.length > 0) {
      if (denial.permissionDenied) {
        return {
          ok: false,
          errorCode: permissionErrorCode,
          retryable: false,
          message: `Headless agy CLI returned an empty JSON object because tool permission '${denial.permissionType ?? "command"}' was auto-denied (${denial.summary}).`,
          validationErrors: ["$: empty object"],
          permissionDenied: true,
          deniedPermission: denial.permissionType ?? "command",
          recommendedAction: buildPermissionDeniedRecommendation(denial.permissionType, {
            orchestrationEnabled,
          }),
          stderrSummary,
        };
      }
      return {
        ok: false,
        errorCode: "STRUCTURED_OUTPUT_MISSING",
        retryable: true,
        message: "agy CLI returned an empty JSON object for a schema with required properties.",
        validationErrors: ["$: empty object"],
        permissionDenied: false,
        stderrSummary,
      };
    }

    const validationErrors = validateAgainstJsonSchema(candidate, schema);
    if (validationErrors.length > 0) {
      return {
        ok: false,
        errorCode: "STRUCTURED_OUTPUT_INVALID",
        retryable: true,
        message: `Structured output failed JSON Schema validation (${validationErrors.slice(0, 3).join("; ")}).`,
        validationErrors: validationErrors.slice(0, 12),
        permissionDenied: false,
        stderrSummary,
      };
    }
  }

  return {
    ok: true,
    structuredOutput: candidate,
  };
}

/**
 * 构造一次有界安全重试提示词（仅用于临时性空结果或 Schema 无效，绝不放开或提升权限）。
 */
export function buildStructuredSafeRetryPrompt(originalPrompt, gateFailure, toolKind = "structured") {
  const limitationRule =
    toolKind === "plan"
      ? "Do NOT invoke shell/command tools; synthesize the best valid JSON plan from the handoff context and document any unverified premises in `assumptions` and `openQuestions`."
      : toolKind === "review"
        ? "Do NOT invoke shell/command tools; review strictly from the provided diff/context and record any unverified checks in `testingGaps`."
        : "Answer directly from the provided prompt and return valid JSON matching the schema.";

  return [
    "[SAFE RETRY — DO NOT INVOKE COMMAND/SHELL TOOLS]",
    `The previous headless attempt failed with ${gateFailure.errorCode}: ${gateFailure.message}`,
    "Rules for this single retry:",
    "1. Do NOT invoke any shell/command execution tools or tools that require interactive permission prompts.",
    `2. ${limitationRule}`,
    "3. Output a complete, valid JSON object strictly satisfying the enforced JSON Schema.",
    "",
    originalPrompt,
  ].join("\n");
}

/**
 * 构造显式降级提示词（仅在调用方 opt-in `allowDegradedOnPermissionDenied: true` 时使用）。
 * 绝不提升权限，要求明确标注未读取代码与假设前提。
 */
export function buildDegradedFallbackPrompt(originalPrompt, gateFailure, toolKind = "plan") {
  const fieldRule =
    toolKind === "plan"
      ? "You MUST explicitly list all unverified code assumptions in `assumptions` and missing codebase facts in `openQuestions`, and NEVER claim you read files or ran commands that were not provided."
      : "You MUST explicitly record every unverified check or missing codebase fact in `testingGaps` and NEVER claim you read unprovided files or executed commands.";

  return [
    "[DEGRADED FALLBACK MODE — NO INTERACTIVE TOOLS]",
    `Headless execution could not run interactive tools (${gateFailure.errorCode}: ${gateFailure.message}).`,
    "Strict degraded fallback rules:",
    "1. Do NOT call any shell, command, or permission-prompting tools.",
    `2. ${fieldRule}`,
    "3. Return a complete, valid JSON object strictly matching the enforced JSON Schema.",
    "",
    originalPrompt,
  ].join("\n");
}
