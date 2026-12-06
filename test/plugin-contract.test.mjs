import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const BASE_TOOLS = [
  "run",
  "continue",
  "plan",
  "review",
  "session_open",
  "session_send",
  "session_close",
  "job_start",
  "job_poll",
  "job_cancel",
  "discover",
  "status",
];

const ORCH_TOOLS = [
  "orch_start",
  "orch_report",
  "orch_status",
  "orch_control",
  "orch_events",
];

test("Magpie 插件契约：零外部依赖且 package.json 符合规范", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "magpie-tools-agy");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "./index.mjs");
  assert.equal(pkg.license, "MIT");
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0);
  assert.equal(Object.keys(pkg.devDependencies ?? {}).length, 0);
  assert.equal(pkg.bin["magpie-tools-agy-mcp"], "./bin/mcp-stdio.mjs");
  // Magpie Discover 卡片元信息字节上限规范（name <= 80B, summary.* <= 300B）
  assert.ok(typeof pkg.magpie?.name === "string" && Buffer.byteLength(pkg.magpie.name, "utf8") <= 80);
  assert.ok(typeof pkg.magpie?.summary?.en === "string" && Buffer.byteLength(pkg.magpie.summary.en, "utf8") <= 300);
  assert.ok(typeof pkg.magpie?.summary?.zh === "string" && Buffer.byteLength(pkg.magpie.summary.zh, "utf8") <= 300);
});

test("Magpie 插件契约：index.mjs 只导出一个 async 插件函数并注册 12 个基础工具 + 5 个可选编排工具", async () => {
  const mod = await import(new URL("../index.mjs", import.meta.url));
  const exportKeys = Object.keys(mod);
  assert.deepEqual(exportKeys, ["AgyTools"], "index.mjs must export ONLY ONE plugin function");

  const pluginFn = mod.AgyTools;
  assert.equal(typeof pluginFn, "function");
  assert.equal(pluginFn.constructor.name, "AsyncFunction");

  const hooks = await pluginFn({ directory: ROOT }, { agyBin: path.join(__dirname, "mock-agy.mjs") });
  assert.ok(hooks && typeof hooks === "object");
  assert.equal(hooks.auth, undefined, "Tools-only plugin must not expose auth/provider proxy hooks");
  assert.ok(hooks.tool && typeof hooks.tool === "object");

  const expectedAll = [...BASE_TOOLS, ...ORCH_TOOLS];
  const toolNames = Object.keys(hooks.tool);
  assert.equal(toolNames.length, 17);
  assert.deepEqual(toolNames.sort(), [...expectedAll].sort());

  for (const [name, def] of Object.entries(hooks.tool)) {
    assert.match(name, /^[A-Za-z0-9_-]{1,48}$/);
    assert.equal(typeof def.description, "string");
    assert.ok(def.description.length > 20, `${name} description should be informative`);
    assert.ok(def.args && typeof def.args === "object" && def.args.type === "object");
    assert.equal(typeof def.execute, "function");
    // 禁止使用 oneOf，确保所有 MCP 客户端完整暴露每个字段
    assert.equal(JSON.stringify(def.args).includes('"oneOf"'), false, `${name} schema must not use oneOf`);
  }

  // 验证 P1 关联字段与 knownConclusions 输入闭环在 MCP Schema 中完整声明
  for (const execTool of ["run", "continue", "plan", "review", "session_open", "job_start", "orch_start"]) {
    assert.equal(hooks.tool[execTool].args.properties.label?.type, "string", `${execTool} exposes label`);
    assert.equal(
      hooks.tool[execTool].args.properties.correlationId?.type,
      "string",
      `${execTool} exposes correlationId`
    );
  }
  for (const handoffTool of ["plan", "review", "orch_start"]) {
    const kc = hooks.tool[handoffTool].args.properties.knownConclusions;
    assert.equal(kc?.type, "array");
    assert.equal(kc?.items?.type, "string");
  }

  // 验证 allowOrchestration=false 时仅暴露原 12 个基础工具
  const disabledHooks = await pluginFn(
    { directory: ROOT },
    { agyBin: path.join(__dirname, "mock-agy.mjs"), allowOrchestration: false }
  );
  assert.deepEqual(Object.keys(disabledHooks.tool).sort(), [...BASE_TOOLS].sort());
});
