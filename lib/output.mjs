import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Magpie 单行 JSON 结果传输上限为 32 MiB，预留充足安全余量
const MAX_MAGPIE_PAYLOAD_BYTES = 24 * 1024 * 1024;

/**
 * 确保日志目录存在并返回绝对路径。
 */
export function ensureLogDir(logDir) {
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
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
  return path.join(logDir, `${safePrefix}-${stamp}-${suffix}.${ext}`);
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

  // 如果整体 JSON 体积过大（例如 structured_output 特别庞大），将完整 JSON 落盘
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
