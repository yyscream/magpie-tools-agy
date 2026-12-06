import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, "../bin/mcp-stdio.mjs");
const MOCK_AGY = path.join(__dirname, "mock-agy.mjs");

function startStdioClient(extraArgs = []) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-mcp-"));
  const child = spawn(
    process.execPath,
    [BIN_PATH, "--agy-bin", MOCK_AGY, "--cwd", __dirname, "--log-dir", logDir, ...extraArgs],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
  );

  let stdoutBuf = Buffer.alloc(0);
  const pendingMessages = [];
  const waiters = [];

  const pump = () => {
    while (waiters.length > 0 && pendingMessages.length > 0) {
      waiters.shift()(pendingMessages.shift());
    }
  };

  child.stdout.on("data", (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    while (stdoutBuf.length > 0) {
      const head = stdoutBuf.subarray(0, Math.min(32, stdoutBuf.length)).toString("ascii");
      if (/^Content-Length:/i.test(head)) {
        const sep = stdoutBuf.indexOf("\r\n\r\n");
        if (sep === -1) break;
        const m = stdoutBuf.subarray(0, sep).toString("ascii").match(/Content-Length:\s*(\d+)/i);
        const len = Number(m[1]);
        if (stdoutBuf.length < sep + 4 + len) break;
        const body = stdoutBuf.subarray(sep + 4, sep + 4 + len).toString("utf8");
        stdoutBuf = stdoutBuf.subarray(sep + 4 + len);
        pendingMessages.push(JSON.parse(body));
        pump();
      } else {
        const nl = stdoutBuf.indexOf(0x0a);
        if (nl === -1) break;
        const line = stdoutBuf.subarray(0, nl).toString("utf8").trim();
        stdoutBuf = stdoutBuf.subarray(nl + 1);
        if (!line) continue;
        pendingMessages.push(JSON.parse(line));
        pump();
      }
    }
  });

  const nextMessage = (timeoutMs = 5_000) =>
    new Promise((resolve, reject) => {
      if (pendingMessages.length > 0) {
        resolve(pendingMessages.shift());
        return;
      }
      const timer = setTimeout(() => reject(new Error("Timed out waiting for MCP response")), timeoutMs);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });

  const sendNdjson = (obj) => {
    child.stdin.write(`${JSON.stringify(obj)}\n`, "utf8");
  };

  const sendContentLength = (obj) => {
    const json = JSON.stringify(obj);
    child.stdin.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`, "utf8");
  };

  const close = async () => {
    child.stdin.end();
    await new Promise((resolve) => child.once("close", resolve));
    fs.rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };

  return { child, sendNdjson, sendContentLength, nextMessage, close };
}

test("独立 MCP stdio Server：支持 NDJSON 协议、工具前缀、12 工具列表与工具调用", async (t) => {
  const client = startStdioClient(["--prefix", "agy_"]);
  t.after(() => client.close());

  client.sendNdjson({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", clientInfo: { name: "test-client", version: "1.0.0" }, capabilities: {} },
  });
  const initRes = await client.nextMessage();
  assert.equal(initRes.id, 1);
  assert.equal(initRes.result.protocolVersion, "2025-03-26");
  assert.equal(initRes.result.serverInfo.name, "magpie-tools-agy");

  client.sendNdjson({ jsonrpc: "2.0", method: "notifications/initialized" });
  client.sendNdjson({ jsonrpc: "2.0", id: 2, method: "ping" });
  assert.deepEqual((await client.nextMessage()).result, {});

  client.sendNdjson({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  const listRes = await client.nextMessage();
  assert.equal(listRes.result.tools.length, 17);
  assert.ok(listRes.result.tools.every((tool) => tool.name.startsWith("agy_")));

  client.sendNdjson({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "agy_plan", arguments: { task: "Build caching layer", label: "mcp-plan", correlationId: "c-4" } },
  });
  const callRes = await client.nextMessage();
  assert.equal(callRes.result.isError, false);
  assert.equal(callRes.result.structuredContent.status, "SUCCESS");
  assert.equal(callRes.result.structuredContent.label, "mcp-plan");
  assert.equal(callRes.result.structuredContent.correlationId, "c-4");
  assert.equal(callRes.result.structuredContent.plan, undefined);
  assert.equal(callRes.result.structuredContent.jsonSchema, undefined);
  assert.ok(callRes.result.structuredContent.structuredOutput.steps.length > 0);

  // 安全拦截应返回 isError: true 而非崩溃
  client.sendNdjson({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "agy_run", arguments: { prompt: "hi", dangerouslySkipPermissions: true } },
  });
  const blockedRes = await client.nextMessage();
  assert.equal(blockedRes.result.isError, true);
  assert.match(blockedRes.result.content[0].text, /disabled by default/i);

  // 验证 orch_status 可通过 MCP stdio 正常调用
  client.sendNdjson({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "agy_orch_status", arguments: {} },
  });
  const orchStatusRes = await client.nextMessage();
  assert.equal(orchStatusRes.result.isError, false);
  assert.equal(orchStatusRes.result.structuredContent.activeCount, 0);
});

test("独立 MCP stdio Server：自动兼容 Content-Length 帧格式", async (t) => {
  const client = startStdioClient();
  t.after(() => client.close());

  client.sendContentLength({
    jsonrpc: "2.0",
    id: "cl-1",
    method: "tools/call",
    params: { name: "status", arguments: {} },
  });
  const res = await client.nextMessage();
  assert.equal(res.id, "cl-1");
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.agy.version, "1.5.22-mock");
});
