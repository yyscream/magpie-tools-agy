import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgyRuntime } from "./plugin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8"));

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

/**
 * 解析独立 MCP stdio 入口的命令行参数。
 */
export function parseCliArgs(argv = []) {
  const options = {};
  let showHelp = false;
  let showVersion = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option ${arg}`);
      }
      i += 1;
      return argv[i];
    };

    switch (arg) {
      case "-h":
      case "--help":
        showHelp = true;
        break;
      case "-v":
      case "--version":
        showVersion = true;
        break;
      case "--agy-bin":
        options.agyBin = next();
        break;
      case "--cwd":
        options.defaultCwd = next();
        break;
      case "--model":
        options.defaultModel = next();
        break;
      case "--effort":
        options.defaultEffort = next();
        break;
      case "--agent":
        options.defaultAgent = next();
        break;
      case "--prefix":
        options.toolPrefix = next();
        break;
      case "--max-concurrent":
        options.maxConcurrentRuns = Number(next());
        break;
      case "--max-sessions":
        options.maxSessions = Number(next());
        break;
      case "--session-idle-ms":
        options.sessionIdleTimeoutMs = Number(next());
        break;
      case "--max-output-chars":
        options.maxOutputChars = Number(next());
        break;
      case "--print-timeout":
        options.defaultPrintTimeout = next();
        break;
      case "--sync-budget-ms":
        options.defaultSyncBudgetMs = Number(next());
        break;
      case "--disable-orchestration":
        options.allowOrchestration = false;
        break;
      case "--log-dir":
        options.logDir = next();
        break;
      case "--no-sandbox":
        options.defaultSandbox = false;
        break;
      case "--allow-dangerous-skip-permissions":
        options.allowDangerousSkipPermissions = true;
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return { options, showHelp, showVersion };
}

export function formatCliHelp() {
  return [
    `magpie-tools-agy MCP stdio server v${PKG.version}`,
    "",
    "Usage: magpie-tools-agy-mcp [options]",
    "",
    "Options:",
    "  --agy-bin <path>                     Path to official agy executable (default: agy)",
    "  --cwd <dir>                          Default working directory for agy invocations",
    "  --model <slug>                       Default agy model slug",
    "  --effort <level>                     Default effort (low|medium|high|xhigh|max)",
    "  --agent <name>                       Default custom agy agent",
    "  --prefix <prefix>                    Optional prefix for MCP tool names (e.g. agy_)",
    "  --max-concurrent <n>                 Max concurrent agy runs (default: 2)",
    "  --max-sessions <n>                   Max warm stream-json sessions (default: 3)",
    "  --session-idle-ms <ms>               Warm session idle auto-close timeout (default: 600000)",
    "  --max-output-chars <n>               Max inline output chars before spilling to log (default: 32000)",
    "  --print-timeout <duration>           Default --print-timeout value (default: 10m)",
    "  --sync-budget-ms <ms>                Default synchronous total budget in ms (default: 45000; 0 disables)",
    "  --disable-orchestration              Disable opt-in orch_* tools",
    "  --log-dir <dir>                      Directory for spilled output and job NDJSON logs",
    "  --no-sandbox                         Disable default --sandbox on non-read-only tools",
    "  --allow-dangerous-skip-permissions   Opt-in to allow dangerouslySkipPermissions on run/continue/session/job",
    "  -v, --version                        Print version and exit",
    "  -h, --help                           Show this help message",
  ].join("\n");
}

/**
 * 零外部依赖的 MCP JSON-RPC 2.0 stdio Server。
 * 自动兼容 NDJSON（MCP 标准 stdio 帧）与 Content-Length（LSP 风格帧）。
 */
export function startMcpStdioServer({
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  pluginInput = {},
  options = {},
  env = process.env,
} = {}) {
  const runtime = createAgyRuntime(pluginInput, options, env);
  const prefix = runtime.config.toolPrefix || "";

  // 构建对外暴露的工具映射（支持可选名称前缀）
  const toolRegistry = new Map();
  for (const [baseName, def] of Object.entries(runtime.tools)) {
    const exposedName = `${prefix}${baseName}`;
    toolRegistry.set(exposedName, {
      name: exposedName,
      baseName,
      description: def.description,
      inputSchema: def.args,
      execute: def.execute,
    });
  }

  let framingMode = "ndjson"; // "ndjson" | "content-length"
  let recvBuffer = Buffer.alloc(0);
  let closed = false;
  const inFlightRequests = new Map();

  const writeMessage = (msg) => {
    if (closed || output.destroyed) return;
    const json = JSON.stringify(msg);
    if (framingMode === "content-length") {
      const byteLength = Buffer.byteLength(json, "utf8");
      output.write(`Content-Length: ${byteLength}\r\n\r\n${json}`, "utf8");
    } else {
      output.write(`${json}\n`, "utf8");
    }
  };

  const sendResult = (id, result) => {
    writeMessage({ jsonrpc: "2.0", id, result });
  };

  const sendError = (id, code, message, data) => {
    const error = data === undefined ? { code, message } : { code, message, data };
    writeMessage({ jsonrpc: "2.0", id, error });
  };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      sendError(null, -32600, "Invalid Request");
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (typeof method !== "string") {
      if (!isNotification) {
        sendError(id, -32600, "Invalid Request: missing method");
      }
      return;
    }

    // 处理通知消息
    if (method === "notifications/initialized") {
      return;
    }

    if (method === "notifications/cancelled") {
      const reqId = params?.requestId;
      if (reqId !== undefined && inFlightRequests.has(reqId)) {
        const ac = inFlightRequests.get(reqId);
        ac.abort(new Error(params?.reason || "Cancelled by client"));
      }
      return;
    }

    if (isNotification) {
      return;
    }

    const abortController = new AbortController();
    inFlightRequests.set(id, abortController);

    try {
      if (method === "initialize") {
        const clientVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)
          ? clientVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];

        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: PKG.name,
            version: PKG.version,
          },
        });
        return;
      }

      if (method === "ping") {
        sendResult(id, {});
        return;
      }

      if (method === "tools/list") {
        const tools = [...toolRegistry.values()].map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }));
        sendResult(id, { tools });
        return;
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (typeof toolName !== "string" || !toolRegistry.has(toolName)) {
          sendError(id, -32602, `Unknown tool: ${String(toolName)}`);
          return;
        }

        const toolDef = toolRegistry.get(toolName);
        try {
          const result = await toolDef.execute(toolArgs, { abort: abortController.signal });
          const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
          const response = {
            content: [{ type: "text", text }],
            isError: false,
          };
          if (result !== null && typeof result === "object" && !Array.isArray(result)) {
            response.structuredContent = result;
          }
          sendResult(id, response);
        } catch (toolErr) {
          const errorPayload = {
            error: toolErr?.message ?? String(toolErr),
            code: toolErr?.code ?? toolErr?.name ?? "ToolError",
            ...(toolErr?.details !== undefined ? { details: toolErr.details } : {}),
          };
          sendResult(id, {
            content: [
              {
                type: "text",
                text: JSON.stringify(errorPayload, null, 2),
              },
            ],
            isError: true,
          });
        }
        return;
      }

      sendError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      sendError(id, -32603, err?.message ?? "Internal error");
    } finally {
      inFlightRequests.delete(id);
    }
  };

  /**
   * 增量解析输入缓冲区：同时支持 Content-Length 帧与换行分隔 NDJSON 帧。
   */
  const drainBuffer = () => {
    while (recvBuffer.length > 0) {
      // 跳过前导空白行
      while (recvBuffer.length > 0 && (recvBuffer[0] === 0x0a || recvBuffer[0] === 0x0d)) {
        recvBuffer = recvBuffer.subarray(1);
      }
      if (recvBuffer.length === 0) break;

      const headSample = recvBuffer.subarray(0, Math.min(recvBuffer.length, 32)).toString("ascii");
      if (/^Content-Length:/i.test(headSample)) {
        const sepIdx = recvBuffer.indexOf("\r\n\r\n");
        const sepAlt = sepIdx === -1 ? recvBuffer.indexOf("\n\n") : -1;
        const headerEnd = sepIdx !== -1 ? sepIdx : sepAlt;
        const sepLen = sepIdx !== -1 ? 4 : 2;
        if (headerEnd === -1) break;

        const headerText = recvBuffer.subarray(0, headerEnd).toString("ascii");
        const match = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          sendError(null, -32700, "Parse error: malformed Content-Length header");
          recvBuffer = recvBuffer.subarray(headerEnd + sepLen);
          continue;
        }
        const bodyLen = Number(match[1]);
        const totalLen = headerEnd + sepLen + bodyLen;
        if (recvBuffer.length < totalLen) break;

        framingMode = "content-length";
        const bodyBuf = recvBuffer.subarray(headerEnd + sepLen, totalLen);
        recvBuffer = recvBuffer.subarray(totalLen);
        dispatchRawJson(bodyBuf.toString("utf8"));
      } else {
        const nlIdx = recvBuffer.indexOf(0x0a);
        if (nlIdx === -1) break;
        const lineBuf = recvBuffer.subarray(0, nlIdx);
        recvBuffer = recvBuffer.subarray(nlIdx + 1);
        const line = lineBuf.toString("utf8").trim();
        if (!line) continue;
        framingMode = "ndjson";
        dispatchRawJson(line);
      }
    }
  };

  const dispatchRawJson = (raw) => {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      sendError(null, -32700, "Parse error: invalid JSON");
      return;
    }
    handleMessage(parsed).catch((err) => {
      errorOutput.write(`[magpie-tools-agy] unhandled RPC error: ${err?.stack || err}\n`);
    });
  };

  const onData = (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    recvBuffer = recvBuffer.length === 0 ? buf : Buffer.concat([recvBuffer, buf]);
    drainBuffer();
  };

  const shutdown = async () => {
    if (closed) return;
    closed = true;
    input.off("data", onData);
    for (const ac of inFlightRequests.values()) {
      ac.abort(new Error("MCP server shutting down"));
    }
    inFlightRequests.clear();
    await runtime.shutdown();
  };

  input.on("data", onData);
  input.once("end", () => {
    shutdown().catch(() => {});
  });
  input.once("close", () => {
    shutdown().catch(() => {});
  });

  return {
    runtime,
    shutdown,
  };
}

export const SERVER_VERSION = PKG.version;
