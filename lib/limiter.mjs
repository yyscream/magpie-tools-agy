/**
 * 并发信号量，用于限制同时执行的 agy 子进程数量（默认 maxConcurrentRuns = 2）。
 * 支持通过 AbortSignal 取消正在排队等待的请求。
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
  }

  /**
   * 申请一个并发槽位，返回释放函数。
   */
  acquire(signal) {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason));
    }

    if (this.active < this.maxConcurrent) {
      return Promise.resolve(this.#grant());
    }

    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const idx = this.queue.indexOf(entry);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          reject(createAbortError(signal.reason));
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }

  /**
   * 在受控并发槽位内执行异步函数，自动统计完成/失败计数并确保释放槽位。
   */
  async run(fn, signal) {
    const release = await this.acquire(signal);
    try {
      const result = await fn();
      this.totalCompleted += 1;
      return result;
    } catch (error) {
      this.totalFailed += 1;
      throw error;
    } finally {
      release();
    }
  }

  snapshot() {
    return {
      active: this.active,
      queued: this.queue.length,
      maxConcurrentRuns: this.maxConcurrent,
      totalStarted: this.totalStarted,
      totalCompleted: this.totalCompleted,
      totalFailed: this.totalFailed,
    };
  }

  #grant() {
    this.active += 1;
    this.totalStarted += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.#drain();
    };
  }

  #drain() {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next.onAbort) {
        // 清理已注册的 abort 监听器无法直接拿到 signal，但一旦已出队且 resolve，重复调用无害
        next.onAbort = null;
      }
      next.resolve(this.#grant());
    }
  }
}

function createAbortError(reason) {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation aborted while waiting for concurrency slot");
  err.name = "AbortError";
  return err;
}
