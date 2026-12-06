const VALID_KINDS = new Set(["run", "session", "job"]);

function createKindCounters() {
  return { active: 0, started: 0, completed: 0, failed: 0, canceled: 0 };
}

function normalizeKind(kind) {
  return VALID_KINDS.has(kind) ? kind : "run";
}

function isAbortError(error) {
  return Boolean(error && (error.name === "AbortError" || /aborted|canceled/i.test(error.message || "")));
}

/**
 * 并发信号量，用于限制同时执行的 agy 子进程数量（默认 maxConcurrentRuns = 2）。
 * 支持按 run / session / job 分类统计，并严格保持：
 *   totalStarted === active + totalCompleted + totalFailed + totalCanceled
 */
export class ConcurrencyLimiter {
  constructor(maxConcurrent = 2) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error("maxConcurrent must be a positive integer");
    }
    this.maxConcurrent = maxConcurrent;
    this.active = 0;
    this.queue = [];
    this.totalStarted = 0;
    this.totalCompleted = 0;
    this.totalFailed = 0;
    this.totalCanceled = 0;
    this.byKind = {
      run: createKindCounters(),
      session: createKindCounters(),
      job: createKindCounters(),
    };
  }

  /**
   * 申请一个并发槽位，返回幂等释放函数 `release(outcome)`（outcome: "completed" | "failed" | "canceled"）。
   */
  acquire(signal, kind = "run") {
    const bucketKey = normalizeKind(kind);
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason));
    }

    if (this.active < this.maxConcurrent) {
      return Promise.resolve(this.#grant(bucketKey));
    }

    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, onAbort: null, signal: signal ?? null, kind: bucketKey };
      if (signal) {
        entry.onAbort = () => {
          const idx = this.queue.indexOf(entry);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          entry.signal = null;
          entry.onAbort = null;
          reject(createAbortError(signal.reason));
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }

  /**
   * 在受控并发槽位内执行异步函数，自动按 outcome 精确计数并确保释放槽位。
   */
  async run(fn, signal, kind = "run") {
    const release = await this.acquire(signal, kind);
    try {
      const result = await fn();
      release("completed");
      return result;
    } catch (error) {
      release(isAbortError(error) ? "canceled" : "failed");
      throw error;
    }
  }

  snapshot() {
    const accounted =
      this.active + this.totalCompleted + this.totalFailed + this.totalCanceled;
    return {
      active: this.active,
      queued: this.queue.length,
      maxConcurrentRuns: this.maxConcurrent,
      totalStarted: this.totalStarted,
      totalCompleted: this.totalCompleted,
      totalFailed: this.totalFailed,
      totalCanceled: this.totalCanceled,
      accountingInvariantOk: this.totalStarted === accounted,
      byKind: {
        run: { ...this.byKind.run },
        session: { ...this.byKind.session },
        job: { ...this.byKind.job },
      },
    };
  }

  #grant(bucketKey) {
    this.active += 1;
    this.totalStarted += 1;
    const bucket = this.byKind[bucketKey];
    bucket.active += 1;
    bucket.started += 1;

    let released = false;
    return (outcome = "completed") => {
      if (released) return;
      released = true;
      this.active -= 1;
      bucket.active -= 1;

      if (outcome === "canceled") {
        this.totalCanceled += 1;
        bucket.canceled += 1;
      } else if (outcome === "failed") {
        this.totalFailed += 1;
        bucket.failed += 1;
      } else {
        this.totalCompleted += 1;
        bucket.completed += 1;
      }

      this.#drain();
    };
  }

  #drain() {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      next.signal = null;
      next.onAbort = null;
      next.resolve(this.#grant(next.kind));
    }
  }
}

function createAbortError(reason) {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation aborted while waiting for concurrency slot");
  err.name = "AbortError";
  return err;
}
