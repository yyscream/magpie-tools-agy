import crypto from "node:crypto";

const DEFAULT_MAX_HISTORY = 50;

/**
 * 同步执行（run / continue / plan / review）的运行记录追踪器。
 * 保留最近 N 次执行的 runId、correlationId、最终状态与错误分类，
 * 以便外层 MCP 超时后通过 `status` 工具反查内部终态和确认无残留活跃任务。
 */
export class RunTracker {
  constructor(maxHistory = DEFAULT_MAX_HISTORY) {
    this.maxHistory = maxHistory;
    this.runs = new Map();
  }

  startRun({
    runId: explicitRunId = null,
    tool,
    label = null,
    correlationId = null,
    requestedModel = null,
    resolvedModel = null,
    resolvedEffort = null,
    syncBudgetMs = 0,
  }) {
    const runId = explicitRunId || `run_${crypto.randomBytes(6).toString("hex")}`;
    const nowMs = Date.now();
    const record = {
      runId,
      tool,
      label,
      correlationId,
      status: "RUNNING",
      conversationId: "",
      requestedModel,
      resolvedModel,
      resolvedEffort,
      syncBudgetMs,
      errorCode: null,
      retryable: null,
      retryAttempt: 0,
      degraded: false,
      exitCode: null,
      wallDurationMs: 0,
      error: null,
      stderrSummary: null,
      startedAtMs: nowMs,
      startedAt: new Date(nowMs).toISOString(),
      finishedAt: null,
    };
    this.runs.set(runId, record);
    this.#pruneOld();
    return runId;
  }

  finishRun(runId, patch = {}) {
    const record = this.runs.get(runId);
    if (!record) return null;
    const nowMs = Date.now();
    Object.assign(record, {
      ...patch,
      wallDurationMs:
        typeof patch.wallDurationMs === "number"
          ? patch.wallDurationMs
          : Math.max(0, nowMs - record.startedAtMs),
      finishedAt: new Date(nowMs).toISOString(),
    });
    this.#pruneOld();
    return record;
  }

  snapshot({ runId, correlationId, limit = 20 } = {}) {
    let list = [...this.runs.values()];
    if (runId) {
      list = list.filter((r) => r.runId === runId);
    }
    if (correlationId) {
      list = list.filter((r) => r.correlationId === correlationId);
    }

    // 最近启动的排在最前
    list.sort((a, b) => b.startedAtMs - a.startedAtMs);
    const bounded = list.slice(0, limit).map((r) => ({
      runId: r.runId,
      tool: r.tool,
      label: r.label,
      correlationId: r.correlationId,
      status: r.status,
      conversationId: r.conversationId,
      requestedModel: r.requestedModel,
      resolvedModel: r.resolvedModel,
      resolvedEffort: r.resolvedEffort,
      syncBudgetMs: r.syncBudgetMs,
      errorCode: r.errorCode,
      retryable: r.retryable,
      retryAttempt: r.retryAttempt,
      degraded: r.degraded,
      exitCode: r.exitCode,
      wallDurationMs: r.wallDurationMs,
      error: r.error,
      stderrSummary: r.stderrSummary,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
    }));

    let activeCount = 0;
    for (const r of this.runs.values()) {
      if (r.status === "RUNNING") activeCount += 1;
    }

    return {
      activeCount,
      retainedCount: this.runs.size,
      runs: bounded,
    };
  }

  #pruneOld() {
    if (this.runs.size <= this.maxHistory) return;
    for (const [id, rec] of this.runs.entries()) {
      if (this.runs.size <= this.maxHistory) break;
      if (rec.status !== "RUNNING") {
        this.runs.delete(id);
      }
    }
  }
}
