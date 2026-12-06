import fs from "node:fs";
import path from "node:path";

export const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
export const VALID_MODES = new Set(["default", "accept-edits", "auto", "plan"]);
const GO_DURATION_RE = /^(?:0|(?:\d+(?:ns|us|µs|ms|s|m|h))+)$/;
const PRIMITIVE_SCHEMAS = new Set(["string", "number", "integer", "boolean"]);

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function assertPlainObject(value, name = "args") {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    throw new Error(`${name} must be a JSON object`);
  }
  return value;
}

export function assertNonEmptyString(value, name, maxLength = 500_000) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} must be a non-empty string`);
  }
  if (value.includes("\0")) {
    throw new Error(`${name} must not contain null bytes`);
  }
  if (value.length > maxLength) {
    throw new Error(`${name} exceeds maximum allowed length (${maxLength} chars)`);
  }
  return value;
}

export function assertOptionalString(value, name, maxLength = 4096) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new Error(`${name} must be a string`);
  }
  if (/[\0\r\n]/.test(value)) {
    throw new Error(`${name} must not contain control characters or newlines`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength) {
    throw new Error(`${name} exceeds maximum allowed length (${maxLength} chars)`);
  }
  return trimmed;
}

export function assertSafeId(value, name = "id") {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (/[\0\r\n\s]/.test(trimmed) || trimmed.length > 256) {
    throw new Error(`${name} contains invalid characters or exceeds 256 chars`);
  }
  return trimmed;
}

export function assertOptionalBoolean(value, name) {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`${name} must be a boolean`);
  }
  return value;
}

export function assertOptionalInt(value, name, min, max) {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * 校验并解析存在的目录路径。
 */
export function resolveDirectory(dirPath, fallbackDir, name = "cwd") {
  const raw = dirPath === undefined || dirPath === null || dirPath === "" ? fallbackDir : dirPath;
  if (typeof raw !== "string" || raw.trim() === "" || /[\0\r\n]/.test(raw)) {
    throw new Error(`${name} must be a valid directory path`);
  }
  const resolved = path.resolve(raw.trim());
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`${name} does not exist: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${name} is not a directory: ${resolved}`);
  }
  return resolved;
}

/**
 * 规范化 --add-dir 参数列表。
 */
export function normalizeAddDirs(addDirs, baseCwd) {
  if (addDirs === undefined) return [];
  if (!Array.isArray(addDirs)) {
    throw new Error("addDirs must be an array of directory paths");
  }
  if (addDirs.length > 32) {
    throw new Error("addDirs accepts at most 32 directories");
  }
  const seen = new Set();
  const result = [];
  for (let i = 0; i < addDirs.length; i += 1) {
    const item = addDirs[i];
    if (typeof item !== "string" || item.trim() === "" || /[\0\r\n]/.test(item)) {
      throw new Error(`addDirs[${i}] must be a valid directory path`);
    }
    const candidate = path.isAbsolute(item.trim())
      ? path.resolve(item.trim())
      : path.resolve(baseCwd, item.trim());
    const resolved = resolveDirectory(candidate, candidate, `addDirs[${i}]`);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      result.push(resolved);
    }
  }
  return result;
}

/**
 * 校验并规范化 --json-schema 参数。
 * 支持 JSON Schema 对象、JSON 字符串、原始类型名或 .json 文件路径。
 */
export function normalizeJsonSchema(value, baseCwd) {
  if (value === undefined || value === null || value === "") return undefined;
  if (isPlainObject(value)) {
    return JSON.stringify(value);
  }
  if (typeof value !== "string") {
    throw new Error("jsonSchema must be a JSON Schema object, JSON string, primitive type name, or .json file path");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("jsonSchema must be non-empty and free of null bytes");
  }
  if (PRIMITIVE_SCHEMAS.has(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!isPlainObject(parsed)) {
        throw new Error("jsonSchema JSON string must decode to an object");
      }
    } catch (err) {
      throw new Error(`jsonSchema is not valid JSON: ${err.message}`);
    }
    return trimmed;
  }
  // 视为 schema 文件路径
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseCwd, trimmed);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`jsonSchema file not found: ${resolved}`);
  }
  if (!stat.isFile()) {
    throw new Error(`jsonSchema path is not a file: ${resolved}`);
  }
  return resolved;
}

/**
 * 校验 --print-timeout 时长字符串（如 "0", "30s", "10m", "1h30m"）。
 */
export function normalizePrintTimeout(value, fallback) {
  const raw = value === undefined || value === null || value === "" ? fallback : value;
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") {
    throw new Error("printTimeout must be a Go duration string such as '5m', '120s', or '0s'");
  }
  const trimmed = raw.trim();
  if (!GO_DURATION_RE.test(trimmed)) {
    throw new Error(`Invalid printTimeout '${trimmed}'; expected duration like '30s', '10m', '1h30m', or '0s'`);
  }
  return trimmed;
}

const GO_DURATION_PART_RE = /(\d+)(ns|us|µs|ms|s|m|h)/g;
const GO_UNIT_MS = {
  ns: 1e-6,
  us: 1e-3,
  "µs": 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

/**
 * 将 Go duration 字符串（如 '20s'、'1m30s'、'10m'、'0s'）解析为毫秒整数；不合法时返回 null。
 */
export function parseGoDurationMs(durationStr) {
  if (typeof durationStr !== "string") return null;
  const trimmed = durationStr.trim();
  if (!GO_DURATION_RE.test(trimmed)) return null;
  if (trimmed === "0") return 0;

  let totalMs = 0;
  GO_DURATION_PART_RE.lastIndex = 0;
  let match;
  while ((match = GO_DURATION_PART_RE.exec(trimmed)) !== null) {
    const qty = Number(match[1]);
    const unit = match[2];
    totalMs += qty * (GO_UNIT_MS[unit] ?? 0);
  }
  return Math.round(totalMs);
}

/**
 * 构建官方 agy CLI 参数数组。
 * 所有参数均通过数组传递（不经 shell 拼接），并严格实施安全默认策略：
 * - 默认开启 --sandbox
 * - 默认禁用 --dangerously-skip-permissions
 * - readOnlyPlan 模式（plan / review）强制 --mode plan --sandbox 且绝对禁止跳过权限
 */
export function buildAgyFlags(rawParams, config, options = {}) {
  const params = assertPlainObject(rawParams);
  const {
    readOnlyPlan = false,
    allowPrintTimeout = true,
    allowContinueFlags = true,
    requireContinueOrConversation = false,
    forcedJsonSchema = undefined,
  } = options;

  const cwd = resolveDirectory(params.cwd, config.defaultCwd, "cwd");
  const args = [];

  // 1. 会话续接参数（--conversation / --continue）
  const conversation = assertOptionalString(
    params.conversation ?? params.conversationId,
    "conversation"
  );
  const continueLast = assertOptionalBoolean(params.continueLast ?? params.continue, "continueLast");

  if (allowContinueFlags) {
    if (conversation && continueLast === true) {
      throw new Error("Cannot set both conversation and continueLast=true");
    }
    if (conversation) {
      args.push("--conversation", conversation);
    } else if (continueLast === true || (requireContinueOrConversation && continueLast !== false)) {
      args.push("--continue");
    } else if (requireContinueOrConversation) {
      throw new Error("Either conversation or continueLast=true must be provided");
    }
  } else if (conversation || continueLast) {
    throw new Error("Conversation resume flags are not supported for this tool");
  }

  // 2. 模型、推理深度、自定义 Agent
  const model = assertOptionalString(params.model, "model") ?? (config.defaultModel || undefined);
  if (model) {
    args.push("--model", model);
  }

  const effort = assertOptionalString(params.effort, "effort") ?? (config.defaultEffort || undefined);
  if (effort) {
    if (!VALID_EFFORTS.has(effort)) {
      throw new Error(`Invalid effort '${effort}'; expected one of: ${[...VALID_EFFORTS].join(", ")}`);
    }
    args.push("--effort", effort);
  }

  const agent = assertOptionalString(params.agent, "agent") ?? (config.defaultAgent || undefined);
  if (agent) {
    args.push("--agent", agent);
  }

  // 3. 执行模式与只读保护
  const requestedMode = assertOptionalString(params.mode, "mode");
  if (readOnlyPlan) {
    if (requestedMode && requestedMode !== "plan") {
      throw new Error("This read-only tool enforces --mode plan and cannot use another mode");
    }
    args.push("--mode", "plan");
  } else if (requestedMode) {
    if (!VALID_MODES.has(requestedMode)) {
      throw new Error(`Invalid mode '${requestedMode}'; expected one of: ${[...VALID_MODES].join(", ")}`);
    }
    if (requestedMode !== "default") {
      args.push("--mode", requestedMode);
    }
  }

  // 4. 附加目录（可重复 --add-dir）
  const addDirs = normalizeAddDirs(params.addDirs, cwd);
  for (const dir of addDirs) {
    args.push("--add-dir", dir);
  }

  // 5. 终端沙箱（默认开启 --sandbox；只读工具强制开启）
  const requestedSandbox = assertOptionalBoolean(params.sandbox, "sandbox");
  let effectiveSandbox;
  if (readOnlyPlan) {
    if (requestedSandbox === false) {
      throw new Error("This read-only tool enforces --sandbox and cannot disable it");
    }
    effectiveSandbox = true;
  } else {
    effectiveSandbox = requestedSandbox ?? config.defaultSandbox;
  }
  if (effectiveSandbox) {
    args.push("--sandbox");
  }

  // 6. --dangerously-skip-permissions 安全硬闸
  const skipPerm = assertOptionalBoolean(
    params.dangerouslySkipPermissions,
    "dangerouslySkipPermissions"
  );
  if (skipPerm === true) {
    if (readOnlyPlan) {
      throw new Error("dangerouslySkipPermissions is strictly forbidden in read-only plan/review tools");
    }
    if (!config.allowDangerousSkipPermissions) {
      throw new Error(
        "dangerouslySkipPermissions is disabled by default for safety. " +
          "Enable plugin option allowDangerousSkipPermissions=true or env MAGPIE_AGY_ALLOW_DANGEROUS_SKIP_PERMISSIONS=true to opt in."
      );
    }
    args.push("--dangerously-skip-permissions");
  }

  // 7. 结构化输出 --json-schema
  const schemaInput = forcedJsonSchema !== undefined ? forcedJsonSchema : params.jsonSchema;
  const schemaArg = normalizeJsonSchema(schemaInput, cwd);
  if (schemaArg !== undefined) {
    args.push("--json-schema", schemaArg);
  }

  // 8. 禁用斜杠命令展开
  const disableSlash = assertOptionalBoolean(params.disableSlashCommands, "disableSlashCommands");
  if (disableSlash === true) {
    args.push("--disable-slash-commands");
  }

  // 9. Print 模式超时
  let effectiveTimeout;
  if (allowPrintTimeout) {
    effectiveTimeout = normalizePrintTimeout(params.printTimeout, config.defaultPrintTimeout);
    if (effectiveTimeout && effectiveTimeout !== "0" && effectiveTimeout !== "0s") {
      args.push("--print-timeout", effectiveTimeout);
    }
  }

  return {
    cwd,
    args,
    effective: {
      cwd,
      model: model ?? null,
      effort: effort ?? null,
      agent: agent ?? null,
      mode: readOnlyPlan ? "plan" : requestedMode ?? "default",
      sandbox: effectiveSandbox,
      dangerouslySkipPermissions: skipPerm === true,
      disableSlashCommands: disableSlash === true,
      printTimeout: effectiveTimeout ?? null,
      addDirs,
      conversation: conversation ?? null,
      continueLast: !conversation && (continueLast === true || (requireContinueOrConversation && continueLast !== false)),
      hasJsonSchema: schemaArg !== undefined,
    },
  };
}
