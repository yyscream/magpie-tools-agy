import { parseJsonEnvelope, runAgyCommand } from "./agy-runner.mjs";

const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);
const DEFAULT_CACHE_TTL_MS = 30_000;

/**
 * 从模型 slug 或人类可读标签中推断推理强度（例如 gemini-4-neon-high -> high）。
 */
export function inferEffortFromModel(modelIdOrLabel) {
  if (typeof modelIdOrLabel !== "string" || !modelIdOrLabel.trim()) return null;
  const text = modelIdOrLabel.trim();

  const slugMatch = text.match(/-(low|medium|high|xhigh|max)$/i);
  if (slugMatch) {
    const level = slugMatch[1].toLowerCase();
    return EFFORT_LEVELS.has(level) ? level : null;
  }

  const labelMatch = text.match(/\((low|medium|high|xhigh|max)\)\s*$/i);
  if (labelMatch) {
    const level = labelMatch[1].toLowerCase();
    return EFFORT_LEVELS.has(level) ? level : null;
  }

  return null;
}

/**
 * 解析官方 `agy -p /model --output-format json` 的输出结果。
 */
export function parseModelCommandOutput(stdout) {
  const envelope = parseJsonEnvelope(stdout);
  if (envelope) {
    const data = envelope.command?.data;
    if (data && typeof data === "object") {
      const id = typeof data.id === "string" && data.id.trim() ? data.id.trim() : null;
      const label = typeof data.label === "string" && data.label.trim() ? data.label.trim() : null;
      const effort =
        typeof data.effort === "string" && EFFORT_LEVELS.has(data.effort.trim().toLowerCase())
          ? data.effort.trim().toLowerCase()
          : inferEffortFromModel(id || label);
      if (id || label || effort) {
        return { id, label, effort };
      }
    }
    if (typeof envelope.response === "string" && envelope.response.trim()) {
      const line = envelope.response.trim().split(/\r?\n/)[0];
      const parts = line.split(/\t+|\s{2,}/).map((p) => p.trim()).filter(Boolean);
      const id = parts[0] || null;
      const label = parts[1] || null;
      return { id, label, effort: inferEffortFromModel(id || label) };
    }
  }
  return null;
}

/**
 * 解析官方 `agy -p /effort --output-format json` 的输出结果。
 */
export function parseEffortCommandOutput(stdout) {
  const envelope = parseJsonEnvelope(stdout);
  if (envelope) {
    const current = envelope.command?.data?.current;
    if (typeof current === "string" && EFFORT_LEVELS.has(current.trim().toLowerCase())) {
      return current.trim().toLowerCase();
    }
    if (typeof envelope.response === "string") {
      const text = envelope.response.trim().toLowerCase();
      if (EFFORT_LEVELS.has(text)) return text;
    }
  }
  return null;
}

/**
 * 通过官方只读内建命令 `agy -p /model` 与 `agy -p /effort` 解析实际生效的模型与推理强度。
 * 零模型推理 token 消耗、不读取任何 OAuth/凭据文件，并带短 TTL 缓存避免重复开销。
 */
export class ModelResolver {
  constructor(config, options = {}) {
    this.config = config;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.cache = new Map();
  }

  /**
   * 解析最终生效的 requestedModel / resolvedModel / resolvedEffort。
   */
  async resolve({
    cwd,
    requestedModel = null,
    requestedEffort = null,
    initModel = null,
    signal,
  } = {}) {
    const reqModel = typeof requestedModel === "string" && requestedModel.trim() ? requestedModel.trim() : null;
    const reqEffort = typeof requestedEffort === "string" && requestedEffort.trim() ? requestedEffort.trim() : null;
    const streamInitModel = typeof initModel === "string" && initModel.trim() ? initModel.trim() : null;

    // 如果 stream-json init 已经提供了明确模型，且能推导出推理强度，则直接使用
    if (streamInitModel) {
      const effort = reqEffort ?? inferEffortFromModel(streamInitModel);
      if (effort) {
        return {
          requestedModel: reqModel,
          requestedEffort: reqEffort,
          resolvedModel: streamInitModel,
          resolvedModelLabel: null,
          resolvedEffort: effort,
        };
      }
    }

    const cacheKey = `${cwd || this.config.defaultCwd}|${reqModel || ""}|${reqEffort || ""}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      const resolvedModel = streamInitModel || cached.value.resolvedModel;
      return {
        requestedModel: reqModel,
        requestedEffort: reqEffort,
        resolvedModel,
        resolvedModelLabel: cached.value.resolvedModelLabel,
        resolvedEffort: reqEffort || cached.value.resolvedEffort || inferEffortFromModel(resolvedModel),
      };
    }

    let resolvedModel = streamInitModel || reqModel;
    let resolvedModelLabel = null;
    let resolvedEffort = reqEffort || inferEffortFromModel(resolvedModel);

    // 调用官方零 token 消耗的 `agy -p /model --output-format json` 获取实际模型与强度
    try {
      const args = ["-p", "/model", "--output-format", "json"];
      if (reqModel) args.push("--model", reqModel);
      if (reqEffort) args.push("--effort", reqEffort);

      const proc = await runAgyCommand(this.config.agyBin, args, {
        cwd: cwd || this.config.defaultCwd,
        signal,
        timeoutMs: Math.min(10_000, this.config.commandTimeoutMs),
      });

      const parsed = parseModelCommandOutput(proc.stdout);
      if (parsed) {
        if (!streamInitModel && parsed.id) resolvedModel = parsed.id;
        if (parsed.label) resolvedModelLabel = parsed.label;
        if (parsed.effort) resolvedEffort = parsed.effort;
      }
    } catch {
      // 探测失败时优雅降级，不阻断主调用
    }

    // 若仍缺少 resolvedEffort，再补充探测 `agy -p /effort --output-format json`
    if (!resolvedEffort) {
      try {
        const effortArgs = ["-p", "/effort", "--output-format", "json"];
        if (resolvedModel) effortArgs.push("--model", resolvedModel);
        const proc = await runAgyCommand(this.config.agyBin, effortArgs, {
          cwd: cwd || this.config.defaultCwd,
          signal,
          timeoutMs: Math.min(10_000, this.config.commandTimeoutMs),
        });
        const parsedEffort = parseEffortCommandOutput(proc.stdout);
        if (parsedEffort) {
          resolvedEffort = parsedEffort;
        }
      } catch {
        // 忽略探测降级错误
      }
    }

    if (!resolvedEffort && resolvedModel) {
      resolvedEffort = inferEffortFromModel(resolvedModel);
    }

    const value = {
      resolvedModel: resolvedModel ?? null,
      resolvedModelLabel: resolvedModelLabel ?? null,
      resolvedEffort: resolvedEffort ?? null,
    };

    if (value.resolvedModel || value.resolvedEffort) {
      this.cache.set(cacheKey, {
        expiresAt: Date.now() + this.cacheTtlMs,
        value,
      });
    }

    return {
      requestedModel: reqModel,
      requestedEffort: reqEffort,
      ...value,
    };
  }

  clearCache() {
    this.cache.clear();
  }
}

/**
 * 将解析后的模型信息回填至 effective 对象，消除 effective.model = null 的盲区。
 */
export function applyResolvedModelToEffective(effective, modelInfo) {
  if (!effective || typeof effective !== "object") return effective;
  return {
    ...effective,
    requestedModel: modelInfo.requestedModel ?? null,
    requestedEffort: modelInfo.requestedEffort ?? null,
    model: modelInfo.resolvedModel ?? effective.model ?? null,
    effort: modelInfo.resolvedEffort ?? effective.effort ?? null,
  };
}
