import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Magpie 单行 JSON 结果传输上限为 32 MiB，预留充足安全余量
const MAX_MAGPIE_PAYLOAD_BYTES = 24 * 1024 * 1024;

// 日志轮转默认策略：保留最近 7 天、最多 500 个本插件生成的日志文件
const DEFAULT_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_LOG_FILES = 500;
const PRUNE_THROTTLE_MS = 5 * 60 * 1000;
const PLUGIN_LOG_FILE_RE = /^agy-[a-zA-Z0-9_-]+\.(?:txt|log|json|ndjson)$/;

const lastPruneByDir = new Map();

/**
 * 清理 logDir 中由本插件生成的过期/超量日志文件（绝不误删其他文件）。
 */
export function pruneOldLogs(logDir, options = {}) {
  const {
    maxAgeMs = DEFAULT_LOG_RETENTION_MS,
    maxFiles = DEFAULT_MAX_LOG_FILES,
    force = false,
    nowMs = Date.now(),
  } = options;

  if (!logDir) return { removed: 0 };

  const last = lastPruneByDir.get(logDir) ?? 0;
  if (!force && nowMs - last < PRUNE_THROTTLE_MS) {
    return { removed: 0, throttled: true };
  }
  lastPruneByDir.set(logDir, nowMs);

  let entries;
  try {
    entries = fs.readdirSync(logDir, { withFileTypes: true });
  } catch {
    return { removed: 0 };
  }

  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !PLUGIN_LOG_FILE_RE.test(entry.name)) continue;
    const fullPath = path.join(logDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      files.push({ fullPath, mtimeMs: stat.mtimeMs });
    } catch {
      // 忽略并发已被删除的文件
    }
  }

  let removed = 0;
  const cutoff = nowMs - maxAgeMs;
  const survivors = [];

  for (const f of files) {
    if (f.mtimeMs < cutoff) {
      try {
        fs.rmSync(f.fullPath, { force: true });
        removed += 1;
      } catch {
        // 忽略删除失败
      }
    } else {
      survivors.push(f);
    }
  }

  if (survivors.length > maxFiles) {
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = survivors.length - maxFiles;
    for (let i = 0; i < excess; i += 1) {
      try {
        fs.rmSync(survivors[i].fullPath, { force: true });
        removed += 1;
      } catch {
        // 忽略删除失败
      }
    }
  }

  return { removed };
}

/**
 * 确保日志目录存在并触发惰性日志清理。
 */
export function ensureLogDir(logDir) {
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  pruneOldLogs(logDir);
  return logDir;
}

/**
 * 生成唯一日志文件路径。
 */
export function createLogFilePath(logDir, prefix = "agy", ext = "log") {
  ensureLogDir(logDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = crypto.randomBytes(4).toString("hex");
  const safePrefix = String(prefix).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "agy";
  const normalizedPrefix = safePrefix.startsWith("agy") ? safePrefix : `agy-${safePrefix}`;
  return path.join(logDir, `${normalizedPrefix}-${stamp}-${suffix}.${ext}`);
}

/**
 * 将大文本落盘保存，返回截断后的首尾摘要与落盘文件路径。
 */
export function spillTextIfNeeded(text, options = {}) {
  const {
    logDir,
    prefix = "agy-output",
    maxChars = 32_000,
    ext = "txt",
  } = options;

  if (typeof text !== "string") {
    return { text: "", truncated: false, originalChars: 0, logFile: null };
  }
  if (text.length <= maxChars) {
    return { text, truncated: false, originalChars: text.length, logFile: null };
  }

  let logFile = null;
  if (logDir) {
    logFile = createLogFilePath(logDir, prefix, ext);
    fs.writeFileSync(logFile, text, { encoding: "utf8", mode: 0o600 });
  }

  // 保留头部 70% 与尾部 30%，方便外层 Agent 同时看到开头结论与结尾报错/总结
  const headChars = Math.max(128, Math.floor(maxChars * 0.7));
  const tailChars = Math.max(64, maxChars - headChars);
  const omittedChars = text.length - headChars - tailChars;
  const notice =
    `\n\n...[truncated ${omittedChars} chars of ${text.length} total` +
    (logFile ? `; full output saved to ${logFile}` : "") +
    `]...\n\n`;

  return {
    text: text.slice(0, headChars) + notice + text.slice(text.length - tailChars),
    truncated: true,
    originalChars: text.length,
    omittedChars,
    logFile,
  };
}

/**
 * 对 agy 返回的结果 envelope 做大输出截断与落盘，并校验不超过 Magpie 传输限制。
 */
export function sanitizeEnvelopeOutput(envelope, options = {}) {
  const {
    logDir,
    prefix = "agy-run",
    maxChars = 32_000,
  } = options;

  const result = { ...envelope };
  const logFiles = [];

  if (typeof result.response === "string") {
    const spilled = spillTextIfNeeded(result.response, {
      logDir,
      prefix: `${prefix}-response`,
      maxChars,
      ext: "txt",
    });
    result.response = spilled.text;
    if (spilled.truncated) {
      result.outputTruncated = true;
      result.originalResponseChars = spilled.originalChars;
      if (spilled.logFile) {
        result.logFile = spilled.logFile;
        logFiles.push(spilled.logFile);
      }
    }
  }

  if (typeof result.stderr === "string" && result.stderr.length > 0) {
    const stderrMax = Math.min(8_000, maxChars);
    const spilledErr = spillTextIfNeeded(result.stderr, {
      logDir,
      prefix: `${prefix}-stderr`,
      maxChars: stderrMax,
      ext: "log",
    });
    result.stderr = spilledErr.text;
    if (spilledErr.truncated && spilledErr.logFile) {
      result.stderrLogFile = spilledErr.logFile;
      logFiles.push(spilledErr.logFile);
    }
  }

  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized, "utf8") > MAX_MAGPIE_PAYLOAD_BYTES) {
    const fullLog = logDir ? createLogFilePath(logDir, `${prefix}-full`, "json") : null;
    if (fullLog) {
      fs.writeFileSync(fullLog, serialized, { encoding: "utf8", mode: 0o600 });
    }
    return {
      conversationId: result.conversationId ?? result.conversation_id ?? "",
      status: result.status ?? "SUCCESS",
      outputTruncated: true,
      logFile: fullLog,
      message: "Result exceeded transport size limit; full JSON payload was saved to logFile.",
      usage: result.usage ?? null,
    };
  }

  if (logFiles.length > 0 && !result.logFile) {
    result.logFile = logFiles[0];
  }

  return result;
}
