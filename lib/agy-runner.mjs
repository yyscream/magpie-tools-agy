import { spawn } from "node:child_process";
import fs from "node:fs";
import { createLogFilePath } from "./output.mjs";

// 远低于 Windows CreateProcessW 32,767 字符上限，避免长 prompt / 大 diff 触发 ENAMETOOLONG
export const ARGV_PROMPT_MAX_CHARS = 8_000;
export const ARGV_SCHEMA_MAX_CHARS = 4_000;

/**
 * 优雅终止子进程：先发 SIGTERM，宽限期后在必要时发 SIGKILL；
 * 在 Windows 上额外用 taskkill /T /F 清理子进程树，防止残留孤儿进程。
 */
export function terminateChild(child, graceMs = 2_000) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      if (process.platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
        try {
          const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            shell: false,
            windowsHide: true,
          });
          killer.unref?.();
        } catch {
          // 忽略 taskkill 不可用错误，继续 fallback 到 SIGKILL
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // 忽略已退出进程错误
      }
    }
  }, graceMs);
  timer.unref?.();
}

/**
 * 为 `agy` 构造安全的 prompt 传输参数：
 * - 普通短 prompt 使用 `-p <prompt>`；
 * - 超长 prompt（例如大 PR diff，超过 ARGV_PROMPT_MAX_CHARS）或以 `-` 开头的 prompt，
 *   自动改走 stdin 管道（省略 `-p`），彻底规避 Windows 32KB 命令行长度上限与 flag 误解析。
 */
export function preparePromptTransport(prompt, outputFormat, flagArgs = []) {
  const useStdin = prompt.length > ARGV_PROMPT_MAX_CHARS || prompt.startsWith("-");
  if (useStdin) {
    return {
      cliArgs: ["--output-format", outputFormat, ...flagArgs],
      stdinText: prompt,
      transport: "stdin",
    };
  }
  return {
    cliArgs: ["-p", prompt, "--output-format", outputFormat, ...flagArgs],
    stdinText: undefined,
    transport: "argv",
  };
}

/**
 * 如果 `--json-schema` 内联 JSON 字符串过大，自动落临时 `.json` 文件并传路径给 `agy`，
 * 返回替换后的参数数组与清理函数。
 */
export function materializeLargeJsonSchema(cliArgs, logDir) {
  const nextArgs = [...cliArgs];
  let tempFile = null;

  for (let i = 0; i < nextArgs.length - 1; i += 1) {
    if (nextArgs[i] === "--json-schema") {
      const value = nextArgs[i + 1];
      if (typeof value === "string" && value.startsWith("{") && value.length > ARGV_SCHEMA_MAX_CHARS && logDir) {
        tempFile = createLogFilePath(logDir, "agy-schema", "json");
        fs.writeFileSync(tempFile, value, { encoding: "utf8", mode: 0o600 });
        nextArgs[i + 1] = tempFile;
      }
      break;
    }
  }

  return {
    args: nextArgs,
    tempSchemaFile: tempFile,
    cleanup() {
      if (tempFile) {
        try {
          fs.rmSync(tempFile, { force: true });
        } catch {
          // 忽略清理失败
        }
        tempFile = null;
      }
    },
  };
}

/**
 * 以安全方式启动官方 agy CLI 子进程（默认 shell: false，杜绝命令注入）。
 * 若 agyBin 指向 .mjs/.js 文件（例如测试 mock），则直接使用当前 Node 解释器启动。
 */
export function spawnAgyProcess(agyBin, args, options = {}) {
  const { cwd, env = process.env, stdio = ["pipe", "pipe", "pipe"] } = options;

  const isJsScript = /\.(mjs|cjs|js)$/i.test(agyBin);
  if (isJsScript) {
    return spawn(process.execPath, [agyBin, ...args], {
      cwd,
      env,
      stdio,
      shell: false,
      windowsHide: true,
    });
  }

  const isWindowsBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(agyBin);
  return spawn(agyBin, args, {
    cwd,
    env,
    stdio,
    shell: isWindowsBatch,
    windowsHide: true,
  });
}

/**
 * 尝试从 stdout 中解析单个 JSON 对象（支持直接解析或回退提取最后一行 JSON）。
 */
export function parseJsonEnvelope(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // 继续尝试逐行逆序解析
  }

  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // 忽略非 JSON 诊断行
    }
  }
  return null;
}

/**
 * 执行一次官方 agy CLI 命令并收集 stdout / stderr / exitCode。
 */
export function runAgyCommand(agyBin, args, options = {}) {
  const {
    cwd,
    signal,
    timeoutMs = 0,
    stdinText = undefined,
    maxBufferBytes = 64 * 1024 * 1024,
  } = options;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Operation aborted before starting agy");
      err.name = "AbortError";
      reject(err);
      return;
    }

    const startedAt = Date.now();
    const child = spawnAgyProcess(agyBin, args, { cwd });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;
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

    const onAbort = () => {
      aborted = true;
      terminateChild(child);
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminateChild(child);
      }, timeoutMs);
      timer.unref?.();
    }

    child.stdout?.on("data", (chunk) => {
      if (stdoutBytes < maxBufferBytes) {
        const remaining = maxBufferBytes - stdoutBytes;
        stdoutChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
      }
      stdoutBytes += chunk.length;
    });

    child.stderr?.on("data", (chunk) => {
      if (stderrBytes < maxBufferBytes) {
        const remaining = maxBufferBytes - stderrBytes;
        stderrChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
      }
      stderrBytes += chunk.length;
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err.code === "ENOENT") {
        reject(new Error(`Official agy CLI executable not found ('${agyBin}'). Install agy or configure agyBin.`));
        return;
      }
      reject(err);
    });

    child.on("close", (code, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const durationMs = Date.now() - startedAt;

      if (aborted) {
        const err = new Error("agy command was aborted");
        err.name = "AbortError";
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }

      resolve({
        exitCode: code ?? -1,
        exitSignal: exitSignal ?? null,
        timedOut,
        durationMs,
        stdout,
        stderr,
      });
    });

    if (child.stdin) {
      child.stdin.on("error", () => {
        // 子进程提前退出时忽略 EPIPE
      });
      if (stdinText !== undefined) {
        child.stdin.write(stdinText, "utf8");
      }
      child.stdin.end();
    }
  });
}

/**
 * 解析 `agy models` 输出为结构化模型列表。
 */
export function parseModelsOutput(stdout) {
  const models = [];
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching available models/i.test(line)) continue;
    const match = line.match(/^([^\s\t]+)(?:[\t ]+(.+))?$/);
    if (!match) continue;
    models.push({
      id: match[1],
      label: (match[2] ?? match[1]).trim(),
    });
  }
  return models;
}

/**
 * 解析 `agy agents` 输出为结构化自定义 Agent 列表。
 */
export function parseAgentsOutput(stdout) {
  const agents = [];
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(fetching|no agents|available agents)/i.test(line)) continue;
    const parts = line.split(/\t+|\s{2,}/).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) continue;
    agents.push({
      name: parts[0],
      description: parts.slice(1).join(" ") || "",
    });
  }
  return agents;
}

/**
 * 解析 `agy conversations list` 输出为结构化会话摘要列表。
 */
export function parseConversationsOutput(stdout) {
  const text = String(stdout ?? "");
  const lines = text.split(/\r?\n/);
  let totalCount = null;
  let totalSize = null;
  const conversations = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const headerMatch = line.match(/^Saved conversations:\s*(\d+)\s*(?:\(total\s+([^)]+)\))?/i);
    if (headerMatch) {
      totalCount = Number(headerMatch[1]);
      totalSize = headerMatch[2]?.trim() ?? null;
      continue;
    }

    if (/^ID\s+SIZE\s+MODIFIED\s+STATUS\s+TITLE/i.test(line)) continue;
    if (/^Showing\s+\d+\s+of\s+\d+/i.test(line)) continue;

    const rowMatch = line.match(
      /^([A-Za-z0-9_-]{6,})\s+(\d+(?:\.\d+)?\s*[KMGT]?B)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/i
    );
    if (rowMatch) {
      conversations.push({
        id: rowMatch[1],
        size: rowMatch[2].trim(),
        modified: rowMatch[3].trim(),
        status: rowMatch[4].trim(),
        title: rowMatch[5].trim(),
      });
    }
  }

  return {
    totalCount: totalCount ?? conversations.length,
    totalSize,
    conversations,
  };
}

/**
 * 规范化 agy -p /usage --output-format json 或 agy usage --json 输出。
 */
export function parseUsageOutput(stdout) {
  const envelope = parseJsonEnvelope(stdout);
  if (envelope) {
    return {
      status: envelope.status ?? "SUCCESS",
      summaryText: envelope.response ?? "",
      groups: envelope.command?.data?.groups ?? null,
      description: envelope.command?.data?.description ?? null,
      error: envelope.error ?? null,
    };
  }
  return {
    status: "RAW",
    summaryText: String(stdout ?? "").trim(),
    groups: null,
    description: null,
    error: null,
  };
}
