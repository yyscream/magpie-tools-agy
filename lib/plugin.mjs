import { resolveConfig } from "./config.mjs";
import { JobManager } from "./job-manager.mjs";
import { ConcurrencyLimiter } from "./limiter.mjs";
import { SessionManager } from "./session-manager.mjs";
import { createTools } from "./tools.mjs";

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
  const sessionManager = new SessionManager(config, limiter);
  const jobManager = new JobManager(config, limiter);

  const runtime = {
    config,
    limiter,
    sessionManager,
    jobManager,
    tools: null,
    async shutdown() {
      activeRuntimes.delete(runtime);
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
