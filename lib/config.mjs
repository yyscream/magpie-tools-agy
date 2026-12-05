import os from "node:os";
import path from "node:path";

/**
 * 默认安全与运行时配置。
 * 本插件严格只调用本地未修改的官方 agy CLI，不读取任何 OAuth token，不做模型反代。
 */
export const DEFAULT_CONFIG = Object.freeze({
  agyBin: "agy",
  defaultCwd: "",
  defaultModel: "",
  defaultEffort: "",
  defaultAgent: "",
  defaultSandbox: true,
  allowDangerousSkipPermissions: false,
  maxConcurrentRuns: 2,
  maxSessions: 3,
  sessionIdleTimeoutMs: 10 * 60 * 1000,
  maxJobs: 8,
  jobRetentionMs: 30 * 60 * 1000,
  maxOutputChars: 32_000,
  defaultPrintTimeout: "10m",
  commandTimeoutMs: 60_000,
  logDir: path.join(os.tmpdir(), "magpie-tools-agy-logs"),
  toolPrefix: "",
});

/**
 * 解析布尔值（支持 boolean 或环境变量字符串）。
 */
function parseBoolean(value, fallback) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off"].includes(normalized)) return false;
  }
  return fallback;
}

/**
 * 解析正整数并钳制在合理区间内。
 */
function parseBoundedInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === "") return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`Invalid integer option (${value}); expected an integer between ${min} and ${max}`);
  }
  return num;
}

/**
 * 从环境变量、Magpie 输入上下文与插件 options 合并得到不可变配置对象。
 */
export function resolveConfig(input = {}, options = {}, env = process.env) {
  const safeInput = input && typeof input === "object" ? input : {};
  const safeOptions = options && typeof options === "object" ? options : {};

  const pickString = (optVal, envVal, fallback = "") => {
    if (typeof optVal === "string" && optVal.trim() !== "") return optVal.trim();
    if (typeof envVal === "string" && envVal.trim() !== "") return envVal.trim();
    return fallback;
  };

  const defaultCwd =
    pickString(safeOptions.defaultCwd, env.MAGPIE_AGY_CWD, "") ||
    (typeof safeInput.directory === "string" && safeInput.directory.trim() !== ""
      ? safeInput.directory.trim()
      : "") ||
    process.cwd();

  const logDir =
    pickString(safeOptions.logDir, env.MAGPIE_AGY_LOG_DIR, "") || DEFAULT_CONFIG.logDir;

  const config = {
    agyBin: pickString(safeOptions.agyBin, env.MAGPIE_AGY_BIN, DEFAULT_CONFIG.agyBin),
    defaultCwd: path.resolve(defaultCwd),
    defaultModel: pickString(safeOptions.defaultModel, env.MAGPIE_AGY_MODEL, DEFAULT_CONFIG.defaultModel),
    defaultEffort: pickString(safeOptions.defaultEffort, env.MAGPIE_AGY_EFFORT, DEFAULT_CONFIG.defaultEffort),
    defaultAgent: pickString(safeOptions.defaultAgent, env.MAGPIE_AGY_AGENT, DEFAULT_CONFIG.defaultAgent),
    defaultSandbox: parseBoolean(
      safeOptions.defaultSandbox ?? env.MAGPIE_AGY_SANDBOX,
      DEFAULT_CONFIG.defaultSandbox
    ),
    allowDangerousSkipPermissions: parseBoolean(
      safeOptions.allowDangerousSkipPermissions ?? env.MAGPIE_AGY_ALLOW_DANGEROUS_SKIP_PERMISSIONS,
      DEFAULT_CONFIG.allowDangerousSkipPermissions
    ),
    maxConcurrentRuns: parseBoundedInt(
      safeOptions.maxConcurrentRuns ?? env.MAGPIE_AGY_MAX_CONCURRENT_RUNS,
      DEFAULT_CONFIG.maxConcurrentRuns,
      1,
      32
    ),
    maxSessions: parseBoundedInt(
      safeOptions.maxSessions ?? env.MAGPIE_AGY_MAX_SESSIONS,
      DEFAULT_CONFIG.maxSessions,
      1,
      16
    ),
    sessionIdleTimeoutMs: parseBoundedInt(
      safeOptions.sessionIdleTimeoutMs ?? env.MAGPIE_AGY_SESSION_IDLE_TIMEOUT_MS,
      DEFAULT_CONFIG.sessionIdleTimeoutMs,
      1_000,
      24 * 60 * 60 * 1000
    ),
    maxJobs: parseBoundedInt(
      safeOptions.maxJobs ?? env.MAGPIE_AGY_MAX_JOBS,
      DEFAULT_CONFIG.maxJobs,
      1,
      64
    ),
    jobRetentionMs: parseBoundedInt(
      safeOptions.jobRetentionMs ?? env.MAGPIE_AGY_JOB_RETENTION_MS,
      DEFAULT_CONFIG.jobRetentionMs,
      1_000,
      24 * 60 * 60 * 1000
    ),
    maxOutputChars: parseBoundedInt(
      safeOptions.maxOutputChars ?? env.MAGPIE_AGY_MAX_OUTPUT_CHARS,
      DEFAULT_CONFIG.maxOutputChars,
      512,
      500_000
    ),
    defaultPrintTimeout: pickString(
      safeOptions.defaultPrintTimeout,
      env.MAGPIE_AGY_PRINT_TIMEOUT,
      DEFAULT_CONFIG.defaultPrintTimeout
    ),
    commandTimeoutMs: parseBoundedInt(
      safeOptions.commandTimeoutMs ?? env.MAGPIE_AGY_COMMAND_TIMEOUT_MS,
      DEFAULT_CONFIG.commandTimeoutMs,
      1_000,
      10 * 60 * 1000
    ),
    logDir: path.resolve(logDir),
    toolPrefix: pickString(safeOptions.toolPrefix, env.MAGPIE_AGY_TOOL_PREFIX, DEFAULT_CONFIG.toolPrefix),
  };

  return Object.freeze(config);
}
