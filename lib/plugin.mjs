import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "./config.mjs";
import { JobManager } from "./job-manager.mjs";
import { ConcurrencyLimiter } from "./limiter.mjs";
import { ModelResolver } from "./model-resolver.mjs";
import { OrchestrationManager } from "./orchestration-manager.mjs";
import { RunTracker } from "./run-tracker.mjs";
import { SessionManager } from "./session-manager.mjs";
import { createTools } from "./tools.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8"));

const activeRuntimes = new Set();
let hooksRegistered = false;

function registerProcessCleanup() {
  if (hooksRegistered) return;
  hooksRegistered = true;

  const cleanupSyncOrAsync = () => {
    for (const rt of activeRuntimes) {
      rt.shutdown().catch(() => {});
    }
  };

  process.once("beforeExit", cleanupSyncOrAsync);
  process.once("SIGTERM", () => {
    cleanupSyncOrAsync();
  });
  process.once("SIGINT", () => {
    cleanupSyncOrAsync();
  });
}

/**
 * 创建完整运行时（供 Magpie 插件入口、独立 MCP stdio 服务器与单元测试复用）。
 */
export function createAgyRuntime(input = {}, options = {}, env = process.env) {
  const config = resolveConfig(input, options, env);
  const limiter = new ConcurrencyLimiter(config.maxConcurrentRuns);
  const modelResolver = new ModelResolver(config);
  const runTracker = new RunTracker();
  const sessionManager = new SessionManager(config, limiter, modelResolver);
  const jobManager = new JobManager(config, limiter, modelResolver, runTracker);
  const orchestrationManager = new OrchestrationManager(config, sessionManager, modelResolver);

  const runtime = {
    config,
    pluginMeta: {
      name: PKG.name ?? "magpie-tools-agy",
      version: PKG.version ?? "0.0.0",
    },
    limiter,
    modelResolver,
    sessionManager,
    jobManager,
    orchestrationManager,
    runTracker,
    tools: null,
    /**
     * 检查当前是否存在并行活跃负载（正在运行的推理槽位、后台任务、热会话或活跃主控流程），
     * 用于在并行场景下阻止歧义的 continueLast 调用，避免串会话。
     */
    hasConcurrentActivity() {
      const lim = limiter.snapshot();
      const ses = sessionManager.snapshot();
      const jobs = jobManager.snapshot();
      const orch = orchestrationManager.snapshot();
      return (
        lim.active > 0 ||
        lim.queued > 0 ||
        ses.activeCount > 0 ||
        jobs.activeCount > 0 ||
        orch.activeCount > 0
      );
    },
    async shutdown() {
      activeRuntimes.delete(runtime);
      await orchestrationManager.shutdown();
      await Promise.all([
        sessionManager.closeAll("shutdown"),
        jobManager.cancelAll(),
      ]);
    },
  };

  runtime.tools = createTools(runtime);
  activeRuntimes.add(runtime);
  registerProcessCleanup();

  return runtime;
}

/**
 * 构建符合 Magpie Tools 规范的插件返回对象 `{ tool }`。
 */
export async function createAgyToolsPlugin(input = {}, options = {}) {
  const runtime = createAgyRuntime(input, options);
  return {
    tool: runtime.tools,
  };
}
