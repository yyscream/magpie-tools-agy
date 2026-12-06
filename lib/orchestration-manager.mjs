import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildExecutorReportPrompt,
  buildOrchestrationBootstrapPrompt,
  buildSchemaRepairPrompt,
  evaluateDirectivePolicy,
  evaluateReportedMutations,
  extractDirectiveFromTurn,
  ORCH_DIRECTIVE_JSON_SCHEMA,
  ORCH_PROTOCOL_VERSION,
  sanitizeAuditText,
  validateDirective,
} from "./orchestration-protocol.mjs";
import {
  assertNonEmptyString,
  assertOptionalBoolean,
  assertOptionalInt,
  assertOptionalString,
  assertPlainObject,
  assertSafeId,
  resolveDirectory,
} from "./validation.mjs";

const MAX_IN_MEMORY_EVENTS = 200;
const ACTIVE_ORCHESTRATION_STATES = new Set([
  "running",
  "advancing",
  "awaiting_executor",
  "awaiting_approval",
  "awaiting_independent_review",
  "needs_reconciliation",
]);
const TERMINAL_ORCHESTRATION_STATES = new Set(["completed", "blocked", "canceled", "taken_over"]);
const VALID_REPORT_STATUSES = new Set(["done", "partial", "blocked", "rejected"]);
const VALID_CONTROL_ACTIONS = new Set([
  "pause",
  "resume",
  "approve",
  "reject_approval",
  "cancel",
  "takeover",
  "reconcile",
]);
const VALID_RECONCILIATION_OUTCOMES = new Set(["completed", "not_executed", "partial"]);

const REPORT_TASK_STATUS_MAP = {
  done: "completed",
  partial: "partial",
  rejected: "rejected",
  blocked: "blocked",
};

const NON_PROGRESS_OR_BUDGET_REASONS = new Set([
  "budget_phases_exhausted",
  "budget_task_retries_exhausted",
  "no_progress_detected",
  "budget_tokens_exhausted",
  "budget_duration_exhausted",
  "budget_executor_steps_exhausted",
]);

function mapReportStatusToTaskStatus(reportStatus) {
  return REPORT_TASK_STATUS_MAP[reportStatus] ?? "completed";
}

function mergeUniqueStrings(target, additions) {
  const seen = new Set(target);
  for (const item of additions ?? []) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        target.push(trimmed);
      }
    }
  }
}

function validateStringArray(value, name, maxItems = 100) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be an array of strings`);
  }
  if (value.length > maxItems) {
    throw new Error(`${name} accepts at most ${maxItems} items`);
  }
  return value
    .map((item, idx) => {
      if (typeof item !== "string") {
        throw new Error(`${name}[${idx}] must be a string`);
      }
      return item.trim();
    })
    .filter(Boolean);
}

function computeProgressFingerprint(report) {
  return JSON.stringify({
    status: report.status,
    summary: report.summary,
    evidence: report.evidence ?? [],
    modifiedFiles: report.modifiedFiles ?? [],
    verification: report.verification ?? [],
    issues: report.issues ?? [],
  });
}

function computeDirectiveFingerprint(directive) {
  if (!directive) return "";
  return JSON.stringify({
    status: directive.status,
    phase: directive.phase,
    instruction: directive.instruction,
    scope: directive.scope,
    permissions: directive.permissions,
  });
}

function createOrchestrationError(code, message, details = {}) {
  const err = new Error(`[${code}] ${message}`);
  err.name = code;
  err.code = code;
  err.details = details;
  return err;
}

function normalizeStringArrayForHash(arr) {
  return Array.isArray(arr) ? arr.map((x) => String(x)) : [];
}

function computeReportPayloadHash(reportObj) {
  const canonical = {
    taskId: String(reportObj.taskId ?? ""),
    revision: Number(reportObj.revision ?? 0),
    status: String(reportObj.status ?? ""),
    summary: String(reportObj.summary ?? ""),
    evidence: normalizeStringArrayForHash(reportObj.evidence),
    artifacts: normalizeStringArrayForHash(reportObj.artifacts),
    verification: normalizeStringArrayForHash(reportObj.verification),
    issues: normalizeStringArrayForHash(reportObj.issues),
    modifiedFiles: normalizeStringArrayForHash(reportObj.modifiedFiles),
    scopeObserved: reportObj.scopeObserved !== false,
    stepsExecuted: Number.isInteger(reportObj.stepsExecuted) ? reportObj.stepsExecuted : 1,
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

function computeEvidenceHash(reportObj) {
  const canonical = {
    evidence: normalizeStringArrayForHash(reportObj.evidence),
    verification: normalizeStringArrayForHash(reportObj.verification),
    artifacts: normalizeStringArrayForHash(reportObj.artifacts),
    modifiedFiles: normalizeStringArrayForHash(reportObj.modifiedFiles),
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

function computeReviewPayloadHash(reviewObj) {
  const canonical = {
    reviewConversationId: String(reviewObj.reviewConversationId ?? ""),
    reviewModel: reviewObj.reviewModel ?? null,
    verdict: String(reviewObj.verdict ?? ""),
    p0Count: Number(reviewObj.p0Count ?? 0),
    p1Count: Number(reviewObj.p1Count ?? 0),
    p2Count: Number(reviewObj.p2Count ?? 0),
    verifiedByExecutor: Boolean(reviewObj.verifiedByExecutor),
    summary: String(reviewObj.summary ?? ""),
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

function buildEffectiveSecuritySnapshot(contract, effective = null) {
  return {
    mode: effective?.mode ?? "plan",
    sandbox: effective?.sandbox !== undefined ? Boolean(effective.sandbox) : true,
    readOnly: Boolean(contract?.readOnly),
    dangerouslySkipPermissions: Boolean(effective?.dangerouslySkipPermissions ?? false),
    cwd: effective?.cwd ?? contract?.cwd ?? "",
    addDirs: [...(effective?.addDirs ?? contract?.addDirs ?? [])],
    allowedPaths: [...(contract?.allowedPaths ?? [])],
    writableScope: [...(contract?.writableScope ?? [])],
    requireIndependentReview: Boolean(contract?.requireIndependentReview),
  };
}

function buildBoundedReportEvidence(reportObj, maxTotalChars = 4000) {
  if (!reportObj || typeof reportObj !== "object") return null;
  let truncated = false;
  const sanitizeSlice = (arr, limit, itemMax = 300) => {
    const raw = Array.isArray(arr) ? arr : [];
    if (raw.length > limit) truncated = true;
    return raw.slice(0, limit).map((item) => {
      const s = String(item ?? "");
      if (s.length > itemMax) truncated = true;
      return sanitizeAuditText(s, itemMax);
    });
  };

  const payload = {
    summary: sanitizeAuditText(reportObj.summary ?? "", 400),
    evidence: sanitizeSlice(reportObj.evidence, 12, 320),
    verification: sanitizeSlice(reportObj.verification, 12, 320),
    artifacts: sanitizeSlice(reportObj.artifacts, 12, 260),
    issues: sanitizeSlice(reportObj.issues, 10, 260),
    modifiedFiles: sanitizeSlice(reportObj.modifiedFiles, 20, 260),
    truncated: false,
  };
  if (typeof reportObj.summary === "string" && reportObj.summary.length > 400) {
    truncated = true;
  }

  for (const field of ["evidence", "verification", "issues", "artifacts", "modifiedFiles"]) {
    while (JSON.stringify(payload).length > maxTotalChars && payload[field].length > 0) {
      payload[field].pop();
      truncated = true;
    }
  }
  payload.truncated = truncated;
  return payload;
}

/**
 * v4 可选主控与多智能体协作编排管理器：
 * - 严格独立于普通 agy 工具，默认不主动激活，仅通过 orch_* 工具显式驱动；
 * - 主控 warm session 强制 --mode plan --sandbox，严禁跳过权限；
 * - 每次任务派发前落盘状态意图，支持重启检测与 needs_reconciliation 核验；
 * - 支持 (orchestrationId, taskId, revision) Single-Flight 幂等与冲突校验、策略越界审批、
 *   Schema 一次纠错、预算与防循环熔断、终态与关闭审计事件、独立审查门禁。
 */
export class OrchestrationManager {
  constructor(config, sessionManager, modelResolver = null) {
    this.config = config;
    this.sessionManager = sessionManager;
    this.modelResolver = modelResolver;
    this.stateDir = config.orchestrationStateDir || path.join(config.logDir, "orchestrations");
    this.orchestrations = new Map();
    this.operationQueues = new Map();
    this.activeAdvances = new Map();
    this.fileMeta = new Map();
  }

  /**
   * 创建并启动一个独立的主控编排流程。
   */
  async start(params = {}, signal) {
    const args = assertPlainObject(params);
    if (this.config.allowOrchestration === false) {
      throw createOrchestrationError(
        "ORCHESTRATION_DISABLED",
        "Orchestration mode is disabled by plugin configuration (allowOrchestration=false).",
        {}
      );
    }

    this.#ensureStateDir();
    this.#syncActiveFromDisk();

    const activeList = this.#listActiveOrchestrations();
    if (activeList.length >= this.config.maxActiveOrchestrations) {
      throw createOrchestrationError(
        "ORCHESTRATION_CONCURRENCY_LIMIT",
        `Maximum active orchestrations reached (${this.config.maxActiveOrchestrations}). ` +
          `Active orchestration: ${activeList[0].orchestrationId} (state=${activeList[0].state}). ` +
          "Complete, cancel, or takeover the active orchestration before starting a new one.",
        {
          activeCount: activeList.length,
          maxActiveOrchestrations: this.config.maxActiveOrchestrations,
          activeOrchestrationId: activeList[0].orchestrationId,
          activeState: activeList[0].state,
        }
      );
    }

    const goal = assertNonEmptyString(args.goal, "goal", 50_000);
    const background =
      args.background === undefined || args.background === ""
        ? ""
        : assertNonEmptyString(args.background, "background", 100_000);
    const cwd = resolveDirectory(args.cwd, this.config.defaultCwd, "cwd");
    const label = assertOptionalString(args.label, "label", 128) ?? null;
    const correlationId = assertOptionalString(args.correlationId, "correlationId", 128) ?? null;
    const requestedModel = assertOptionalString(args.model, "model") ?? null;
    const requestedEffort = assertOptionalString(args.effort, "effort") ?? null;
    const agent = assertOptionalString(args.agent, "agent") ?? null;
    const syncWaitMs = this.#resolveSyncWaitMs(args.syncWaitMs);

    const addDirs = validateStringArray(args.addDirs, "addDirs", 32).map((d) =>
      path.isAbsolute(d) ? path.resolve(d) : path.resolve(cwd, d)
    );
    const allowedPaths = validateStringArray(args.allowedPaths, "allowedPaths", 100);
    const writableScope = validateStringArray(args.writableScope, "writableScope", 100);
    const forbiddenActions = validateStringArray(args.forbiddenActions, "forbiddenActions", 100);
    const requireApprovalFor = validateStringArray(args.requireApprovalFor, "requireApprovalFor", 50);
    const constraints = validateStringArray(args.constraints, "constraints", 100);
    const acceptanceCriteria = validateStringArray(args.acceptanceCriteria, "acceptanceCriteria", 100);
    const knownConclusions = validateStringArray(args.knownConclusions, "knownConclusions", 100);

    const explicitReadOnly = assertOptionalBoolean(args.readOnly, "readOnly");
    const readOnly = explicitReadOnly ?? writableScope.length === 0;
    if (explicitReadOnly === false && writableScope.length === 0) {
      throw new Error("readOnly=false requires a non-empty writableScope array to enforce write boundaries.");
    }

    const requireIndependentReview =
      assertOptionalBoolean(args.requireIndependentReview, "requireIndependentReview") ?? true;

    const maxPhases =
      assertOptionalInt(args.maxPhases, "maxPhases", 1, 32) ?? this.config.defaultMaxPhases;
    const maxTaskRetries =
      assertOptionalInt(args.maxTaskRetries, "maxTaskRetries", 0, 10) ??
      this.config.defaultMaxTaskRetries;
    const maxNoProgressRounds =
      assertOptionalInt(args.maxNoProgressRounds, "maxNoProgressRounds", 1, 10) ??
      this.config.defaultMaxNoProgressRounds;
    const maxTotalTokens = assertOptionalInt(args.maxTotalTokens, "maxTotalTokens", 1_000, 10_000_000) ?? null;
    const maxDurationMs = assertOptionalInt(args.maxDurationMs, "maxDurationMs", 5_000, 24 * 60 * 60 * 1000) ?? null;
    const maxExecutorSteps = assertOptionalInt(args.maxExecutorSteps, "maxExecutorSteps", 1, 10_000) ?? null;

    const orchestrationId = `orch_${crypto.randomBytes(6).toString("hex")}`;
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    const orch = {
      orchestrationId,
      protocolVersion: ORCH_PROTOCOL_VERSION,
      stateVersion: 1,
      label,
      correlationId,
      state: "running",
      pauseReason: null,
      pauseReasons: [],
      pausedAtMs: null,
      pausedDurationMs: 0,
      advancingMeta: null,
      contract: {
        goal,
        background,
        cwd,
        addDirs,
        allowedPaths: allowedPaths.length > 0 ? allowedPaths : [cwd],
        writableScope,
        readOnly,
        forbiddenActions,
        requireApprovalFor,
        requireIndependentReview,
        constraints,
        acceptanceCriteria,
        knownConclusions,
      },
      budget: {
        maxPhases,
        maxTaskRetries,
        maxNoProgressRounds,
        maxTotalTokens,
        maxDurationMs,
        maxExecutorSteps,
        phasesUsed: 0,
        executorStepsUsed: 0,
        totalTokensUsed: 0,
        noProgressStreak: 0,
        repeatedDirectiveStreak: 0,
        taskRetries: {},
        taskAttempts: {},
        taskNonDoneAttempts: {},
      },
      session: {
        sessionId: null,
        conversationId: "",
        requestedModel,
        requestedEffort,
        resolvedModel: null,
        resolvedModelLabel: null,
        resolvedEffort: null,
        agent,
        active: false,
        lastConversationCumulativeTokens: 0,
      },
      currentTask: null,
      pendingApproval: null,
      pendingResumeReport: null,
      pendingResumeDirective: null,
      pendingResumeStart: false,
      rejectedApprovalsCount: 0,
      independentReview: {
        required: requireIndependentReview,
        status: "not_needed",
        record: null,
      },
      recordedMutations: [],
      artifacts: [],
      completedReports: {},
      completedReviews: {},
      lastProgressFingerprint: null,
      lastDirectiveFingerprint: null,
      lastErrorSummary: null,
      events: [],
      nextEventSeq: 1,
      createdAt: nowIso,
      createdAtMs: nowMs,
      lastEventAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
    };

    const contractSecurity = buildEffectiveSecuritySnapshot(orch.contract);
    this.orchestrations.set(orchestrationId, orch);
    this.#recordEvent(orch, {
      type: "orchestration_created",
      state: orch.state,
      goal: orch.contract.goal,
      readOnly: orch.contract.readOnly,
      security: contractSecurity,
    });
    this.#touchUpdatedAt(orch);
    this.#persist(orch);

    this.#launchBackgroundAdvance(orch, {
      source: "start",
      isStart: true,
      taskId: null,
      revision: null,
      prompt: buildOrchestrationBootstrapPrompt(orch),
      pendingEntry: null,
    });

    const waitOutcome = await this.#awaitAdvanceOrTimeout(orchestrationId, syncWaitMs, signal);
    if (waitOutcome.completed && waitOutcome.terminalError && waitOutcome.source === "start") {
      throw waitOutcome.terminalError;
    }

    return this.#withOrchestrationLock(orchestrationId, async () => this.#formatStateResponse(orch));
  }

  /**
   * 提交执行阶段报告或独立审查核验结果，驱动主控状态机推进（同一 orchestrationId 串行 Single-Flight）。
   */
  async report(params = {}, signal) {
    const args = assertPlainObject(params);
    const orchestrationId = assertSafeId(args.orchestrationId, "orchestrationId");
    const syncWaitMs = this.#resolveSyncWaitMs(args.syncWaitMs);

    const preAdvance = await this.#withOrchestrationLock(orchestrationId, async () => {
      const orch = this.#requireOrchestration(orchestrationId);

      // 路径 A：提交独立审查结果
      if (args.independentReview !== undefined) {
        return this.#prepareIndependentReviewAdvance(orch, args.independentReview);
      }

      const taskId = assertSafeId(args.taskId, "taskId");
      const revision = assertOptionalInt(args.revision, "revision", 1, 1000);
      if (revision === undefined) {
        throw new Error("revision is required and must be an integer >= 1");
      }
      const status = assertOptionalString(args.status, "status");
      if (!status || !VALID_REPORT_STATUSES.has(status)) {
        throw new Error(`status must be one of: ${[...VALID_REPORT_STATUSES].join(", ")}`);
      }
      const summary = assertNonEmptyString(args.summary, "summary", 50_000);

      const evidence = validateStringArray(args.evidence, "evidence", 100);
      const artifacts = validateStringArray(args.artifacts, "artifacts", 100);
      const verification = validateStringArray(args.verification, "verification", 100);
      const issues = validateStringArray(args.issues, "issues", 100);
      const modifiedFiles = validateStringArray(args.modifiedFiles, "modifiedFiles", 200);
      const scopeObserved = assertOptionalBoolean(args.scopeObserved, "scopeObserved") ?? true;
      const stepsExecuted = assertOptionalInt(args.stepsExecuted, "stepsExecuted", 0, 1000) ?? 1;

      const reportObj = {
        taskId,
        revision,
        status,
        summary,
        evidence,
        artifacts,
        verification,
        issues,
        modifiedFiles,
        scopeObserved,
        stepsExecuted,
      };
      const incomingHash = computeReportPayloadHash(reportObj);
      const evidenceSha256 = computeEvidenceHash(reportObj);
      const idempotencyKey = `${taskId}:${revision}`;
      const reportRef = `report:${orchestrationId}:${taskId}:r${revision}`;

      // 1. 严格幂等检查（作用域 (orchestrationId, taskId, revision)）：
      //    F2：完全相同负载 -> 零副作用重放当前实时状态，并附带 originalOutcome 供审计；
      //    相同键不同负载 -> 拒绝冲突并保留首次记录
      if (Object.hasOwn(orch.completedReports, idempotencyKey)) {
        const saved = orch.completedReports[idempotencyKey];
        const savedHash = saved.payloadHash ?? computeReportPayloadHash(saved.report ?? {});
        if (incomingHash === savedHash) {
          return {
            done: true,
            response: this.#buildIdempotentReplayResponse(orch, idempotencyKey, saved),
          };
        }
        throw createOrchestrationError(
          "ORCHESTRATION_IDEMPOTENCY_CONFLICT",
          `Idempotency conflict for orchestration '${orchestrationId}' key '${idempotencyKey}': payload differs from the previously recorded report.`,
          {
            orchestrationId,
            taskId,
            revision,
            idempotencyKey,
            state: orch.state,
            expectedPayloadHash: savedHash,
            receivedPayloadHash: incomingHash,
          }
        );
      }

      // 2. 状态守卫
      if (orch.state === "advancing") {
        throw createOrchestrationError(
          "ORCHESTRATION_ADVANCING",
          `Orchestration ${orchestrationId} is currently advancing in the background. Poll orch_status(orchestrationId, waitMs=...) first.`,
          { orchestrationId, taskId, revision, state: orch.state, advancingMeta: orch.advancingMeta ?? null }
        );
      }
      if (orch.state === "needs_reconciliation") {
        throw createOrchestrationError(
          "ORCHESTRATION_NEEDS_RECONCILIATION",
          `Orchestration ${orchestrationId} requires reconciliation before accepting reports. ` +
            "Verify workspace state and call orch_control(action='reconcile', reconciliationOutcome=...) first.",
          { orchestrationId, taskId, revision, state: orch.state }
        );
      }
      if (orch.state === "awaiting_approval") {
        throw createOrchestrationError(
          "ORCHESTRATION_AWAITING_APPROVAL",
          `Orchestration ${orchestrationId} is awaiting approval. ` +
            "Call orch_control(action='approve' or 'reject_approval') before submitting reports.",
          { orchestrationId, taskId, revision, state: orch.state }
        );
      }
      if (orch.state === "awaiting_independent_review") {
        throw createOrchestrationError(
          "ORCHESTRATION_AWAITING_INDEPENDENT_REVIEW",
          `Orchestration ${orchestrationId} is awaiting independentReview submission. ` +
            "Run a separate review conversation and submit via orch_report(independentReview=...).",
          { orchestrationId, taskId, revision, state: orch.state }
        );
      }
      if (TERMINAL_ORCHESTRATION_STATES.has(orch.state)) {
        throw createOrchestrationError(
          "ORCHESTRATION_TERMINAL_STATE",
          `Orchestration ${orchestrationId} is already in terminal state '${orch.state}'.`,
          { orchestrationId, taskId, revision, state: orch.state }
        );
      }
      if (orch.state === "paused") {
        throw createOrchestrationError(
          "ORCHESTRATION_PAUSED",
          `Orchestration ${orchestrationId} is paused (reason=${orch.pauseReason ?? "manual"}). ` +
            "Call orch_control(action='resume') or orch_control(action='cancel') first.",
          { orchestrationId, taskId, revision, state: orch.state, pauseReason: orch.pauseReason ?? null }
        );
      }

      // 3. 过期 / 非当前指令检查：非已保存重放的情况下，必须匹配当前指令 taskId + revision
      if (
        orch.currentTask &&
        (orch.currentTask.taskId !== taskId || orch.currentTask.revision !== revision)
      ) {
        throw createOrchestrationError(
          "ORCHESTRATION_STALE_DIRECTIVE",
          `Stale or mismatched directive report '${taskId}:${revision}' for orchestration '${orchestrationId}'; expected '${orch.currentTask.taskId}:${orch.currentTask.revision}'.`,
          {
            orchestrationId,
            taskId,
            revision,
            state: orch.state,
            expectedTaskId: orch.currentTask.taskId,
            expectedRevision: orch.currentTask.revision,
          }
        );
      }

      // 4. 先记录已发生修改、消耗与审计摘要，并校验上报修改边界（P1-6）
      mergeUniqueStrings(orch.recordedMutations, modifiedFiles);
      mergeUniqueStrings(orch.artifacts, artifacts);
      orch.budget.executorStepsUsed = (orch.budget.executorStepsUsed ?? 0) + stepsExecuted;
      if (orch.currentTask && orch.currentTask.taskId === taskId) {
        orch.currentTask.status = mapReportStatusToTaskStatus(status);
      }
      this.#recordEvent(orch, {
        type: "executor_report_received",
        taskId,
        revision,
        status,
        stepsExecuted,
        modifiedFilesCount: modifiedFiles.length,
        artifactsCount: artifacts.length,
        reportSummary: sanitizeAuditText(summary, 300),
        reportSha256: incomingHash,
        evidenceSha256,
        reportRef,
      });

      const mutationCheck = evaluateReportedMutations(modifiedFiles, scopeObserved, orch.contract);
      if (!mutationCheck.allowed) {
        this.#recordEvent(orch, {
          type: "contract_scope_violation_reported",
          taskId,
          revision,
          violations: mutationCheck.violations,
        });
        orch.lastErrorSummary = mutationCheck.violations.map((v) => v.message).join("; ");
        const pendingEntry = {
          reportObj,
          taskId,
          revision,
          source: "executor_report",
          idempotencyKey,
        };
        await this.#pauseWithPendingReport(orch, ["contract_scope_violation"], pendingEntry);
        this.#touchUpdatedAt(orch);
        const snapshot = this.#formatStateResponse(orch);
        orch.completedReports[idempotencyKey] = {
          report: reportObj,
          payloadHash: incomingHash,
          evidenceSha256,
          reportRef,
          responseSnapshot: snapshot,
          recordedAt: new Date().toISOString(),
        };
        this.#persist(orch);
        return { done: true, response: snapshot };
      }

      // 5. P2-3 & F5：taskAttempts 记录全部提交次数；taskNonDoneAttempts 记录非 done；taskRetries 解耦首次零步 partial
      const fingerprint = computeProgressFingerprint(reportObj);
      const hasNewActivity = evidence.length > 0 || modifiedFiles.length > 0 || verification.length > 0;
      const isZeroProgressPartial = status === "partial" && stepsExecuted === 0 && !hasNewActivity;

      if (orch.lastProgressFingerprint === fingerprint || (!hasNewActivity && status !== "done")) {
        orch.budget.noProgressStreak += 1;
      } else {
        orch.budget.noProgressStreak = 0;
      }
      orch.lastProgressFingerprint = fingerprint;

      orch.budget.taskAttempts = orch.budget.taskAttempts ?? {};
      orch.budget.taskAttempts[taskId] = (orch.budget.taskAttempts[taskId] ?? 0) + 1;

      if (status !== "done") {
        orch.budget.taskNonDoneAttempts = orch.budget.taskNonDoneAttempts ?? {};
        orch.budget.taskNonDoneAttempts[taskId] = (orch.budget.taskNonDoneAttempts[taskId] ?? 0) + 1;
        const skipRetryCountForFirstZeroPartial =
          isZeroProgressPartial && orch.budget.taskNonDoneAttempts[taskId] === 1 && revision === 1;
        if (status === "rejected" || status === "blocked" || !skipRetryCountForFirstZeroPartial) {
          orch.budget.taskRetries[taskId] = (orch.budget.taskRetries[taskId] ?? 0) + 1;
        }
      }

      const pendingEntry = {
        reportObj,
        taskId,
        revision,
        source: "executor_report",
        idempotencyKey,
      };

      // P0-2：调用主控前先原子落盘幂等记录与待续报负载，避免中途超时/崩坏导致重试双倍扣费
      orch.completedReports[idempotencyKey] = {
        report: reportObj,
        payloadHash: incomingHash,
        evidenceSha256,
        reportRef,
        responseSnapshot: null,
        recordedAt: new Date().toISOString(),
      };

      const pauseReasons = this.#checkBudgetViolations(orch, taskId);
      if (pauseReasons.length > 0) {
        await this.#pauseWithPendingReport(orch, pauseReasons, pendingEntry);
        this.#touchUpdatedAt(orch);
        const snapshot = this.#formatStateResponse(orch);
        orch.completedReports[idempotencyKey].responseSnapshot = snapshot;
        this.#persist(orch);
        return { done: true, response: snapshot };
      }

      // 6. 转入后台 advancing 并在同步等待窗口内等待结果（不杀长思考子进程）
      this.#launchBackgroundAdvance(orch, {
        source: "executor_report",
        isStart: false,
        taskId,
        revision,
        prompt: buildExecutorReportPrompt(orch, reportObj),
        pendingEntry,
        reportIdempotencyKey: idempotencyKey,
      });

      return { done: false, idempotencyKey };
    });

    if (preAdvance.done) {
      if (preAdvance.finalizeAsync) {
        return this.#withOrchestrationLock(orchestrationId, async () => preAdvance.finalizeAsync());
      }
      return preAdvance.response;
    }

    await this.#awaitAdvanceOrTimeout(orchestrationId, syncWaitMs, signal);

    return this.#withOrchestrationLock(orchestrationId, async () => {
      const orch = this.#requireOrchestration(orchestrationId);
      const snap = this.#formatStateResponse(orch);
      let updated = false;
      if (preAdvance.idempotencyKey && orch.completedReports?.[preAdvance.idempotencyKey]) {
        if (!orch.completedReports[preAdvance.idempotencyKey].responseSnapshot) {
          orch.completedReports[preAdvance.idempotencyKey].responseSnapshot = snap;
          updated = true;
        }
      }
      if (preAdvance.reviewId && orch.completedReviews?.[preAdvance.reviewId]) {
        if (!orch.completedReviews[preAdvance.reviewId].responseSnapshot) {
          orch.completedReviews[preAdvance.reviewId].responseSnapshot = snap;
          updated = true;
        }
      }
      if (updated) {
        this.#persist(orch);
      }
      return snap;
    });
  }

  /**
   * 查询单个 orchestration 或全部主控概要状态（支持 waitMs 长轮询等待 advancing）。
   */
  async status(params = {}, signal) {
    const args = assertPlainObject(params);
    const waitMs = assertOptionalInt(args.waitMs, "waitMs", 0, 45_000) ?? 0;
    this.#syncActiveFromDisk();

    if (args.orchestrationId !== undefined && args.orchestrationId !== "") {
      const id = assertSafeId(args.orchestrationId, "orchestrationId");
      if (waitMs > 0 && this.activeAdvances.has(id)) {
        await this.#awaitAdvanceOrTimeout(id, waitMs, signal);
      }
      const orch = this.#requireOrchestration(id);
      return this.#formatStateResponse(orch);
    }

    return this.snapshot();
  }

  /**
   * 对主控流程执行生命周期控制（pause / resume / approve / reject_approval / cancel / takeover / reconcile）。
   */
  async control(params = {}, signal) {
    const args = assertPlainObject(params);
    const orchestrationId = assertSafeId(args.orchestrationId, "orchestrationId");
    const action = assertOptionalString(args.action, "action");
    if (!action || !VALID_CONTROL_ACTIONS.has(action)) {
      throw new Error(`action must be one of: ${[...VALID_CONTROL_ACTIONS].join(", ")}`);
    }
    const syncWaitMs = this.#resolveSyncWaitMs(args.syncWaitMs);

    const step = await this.#withOrchestrationLock(orchestrationId, async () => {
      const orch = this.#requireOrchestration(orchestrationId);
      const reason = assertOptionalString(args.reason, "reason", 2_000) ?? null;
      const approver = assertOptionalString(args.approver, "approver", 128) ?? "user";

      if (action === "cancel" || action === "takeover") {
        if (TERMINAL_ORCHESTRATION_STATES.has(orch.state)) {
          return {
            done: true,
            response: {
              ...this.#formatStateResponse(orch),
              idempotentNoop: true,
              noopReason: `already_in_terminal_state_${orch.state}`,
              rollbackPerformed: false,
              warning: `Orchestration is already in terminal state '${orch.state}'; no state change performed.`,
            },
          };
        }
        const activeAdv = this.activeAdvances.get(orchestrationId);
        if (activeAdv) {
          activeAdv.abortController.abort(new Error(`Orchestration ${action} requested`));
        }
        const finishedAt = new Date().toISOString();
        orch.state = action === "cancel" ? "canceled" : "taken_over";
        orch.pauseReason = reason || action;
        orch.pauseReasons = [orch.pauseReason];
        orch.advancingMeta = null;
        this.#markPausedClock(orch);
        orch.finishedAt = finishedAt;
        orch.pendingApproval = null;
        orch.pendingResumeReport = null;
        orch.pendingResumeDirective = null;
        orch.pendingResumeStart = false;
        if (
          orch.currentTask &&
          ["in_flight", "awaiting_approval", "reconciling", "paused_before_dispatch"].includes(
            orch.currentTask.status
          )
        ) {
          orch.currentTask.status = action === "cancel" ? "canceled" : "taken_over";
        }
        this.#recordEvent(orch, {
          type: action === "cancel" ? "orchestration_canceled" : "orchestration_taken_over",
          ...this.#buildTerminalEventMeta(orch, orch.pauseReason, finishedAt),
          recordedMutations: orch.recordedMutations,
        });
        await this.#releaseSession(orch, action);
        this.#touchUpdatedAt(orch);
        this.#persist(orch);
        const terminalWarning = {
          rollbackPerformed: false,
          warning:
            "Cancellation/takeover stops new dispatches and releases the orchestrator session, " +
            "but does NOT automatically roll back already-applied workspace changes.",
        };
        return {
          done: true,
          waitForAdvance: activeAdv?.promise ?? null,
          terminalWarning,
          response: {
            ...this.#formatStateResponse(orch),
            ...terminalWarning,
          },
        };
      }

      if (action === "pause") {
        if (TERMINAL_ORCHESTRATION_STATES.has(orch.state)) {
          throw createOrchestrationError(
            "ORCHESTRATION_TERMINAL_STATE",
            `Cannot pause orchestration in terminal state '${orch.state}'.`,
            { orchestrationId, state: orch.state, action }
          );
        }
        const activeAdv = this.activeAdvances.get(orchestrationId);
        if (activeAdv) {
          activeAdv.abortController.abort(new Error("Paused by user"));
        }
        orch.state = "paused";
        orch.pauseReason = reason || "user_paused";
        orch.pauseReasons = [orch.pauseReason];
        orch.advancingMeta = null;
        this.#markPausedClock(orch);
        this.#recordEvent(orch, {
          type: "orchestration_paused",
          reason: orch.pauseReason,
          reasons: orch.pauseReasons,
        });
        await this.#releaseSession(orch, "paused");
        this.#touchUpdatedAt(orch);
        this.#persist(orch);
        return {
          done: true,
          waitForAdvance: activeAdv?.promise ?? null,
          response: this.#formatStateResponse(orch),
        };
      }

      if (action === "approve") {
        if (orch.state !== "awaiting_approval" || !orch.pendingApproval) {
          throw createOrchestrationError(
            "ORCHESTRATION_INVALID_STATE",
            `Orchestration ${orchestrationId} is not awaiting approval (state=${orch.state}).`,
            { orchestrationId, state: orch.state, action }
          );
        }
        const directive = orch.pendingApproval.directive;
        this.#recordEvent(orch, {
          type: "approval_granted",
          approver,
          reason,
          taskId: directive.taskId,
          revision: directive.revision,
        });
        orch.pendingApproval = null;
        orch.pauseReason = null;
        orch.pauseReasons = [];
        this.#clearPausedClock(orch);

        if (directive.status === "needsApproval" || directive.permissions === "approval-required") {
          directive.status = "continue";
        }
        orch.currentTask = {
          taskId: directive.taskId,
          revision: directive.revision,
          phase: directive.phase,
          status: "in_flight",
          directive,
          policyCheck: { allowed: true, approvedBy: approver, approvalReason: reason },
          dispatchedAt: new Date().toISOString(),
        };
        orch.state = "awaiting_executor";
        this.#touchUpdatedAt(orch);
        this.#persist(orch);
        return { done: true, response: this.#formatStateResponse(orch) };
      }

      if (action === "reject_approval") {
        if (orch.state !== "awaiting_approval" || !orch.pendingApproval) {
          throw createOrchestrationError(
            "ORCHESTRATION_INVALID_STATE",
            `Orchestration ${orchestrationId} is not awaiting approval (state=${orch.state}).`,
            { orchestrationId, state: orch.state, action }
          );
        }
        const rejectedDirective = orch.pendingApproval.directive;
        const pendingViolations = orch.pendingApproval.violations ?? [];
        const rejectNote = reason || "User/policy rejected the requested permission or out-of-scope action.";
        orch.pendingApproval = null;
        this.#clearPausedClock(orch);
        orch.rejectedApprovalsCount = (orch.rejectedApprovalsCount ?? 0) + 1;
        if (orch.currentTask && orch.currentTask.taskId === rejectedDirective.taskId) {
          orch.currentTask.status = "rejected";
        }
        this.#recordEvent(orch, {
          type: "approval_rejected",
          approver,
          reason: rejectNote,
          taskId: rejectedDirective.taskId,
          revision: rejectedDirective.revision,
        });

        const rejectReport = {
          taskId: rejectedDirective.taskId,
          revision: rejectedDirective.revision,
          status: "rejected",
          summary: `Approval rejected before execution: ${rejectNote}`,
          evidence:
            pendingViolations.length > 0
              ? pendingViolations.map((v) => v.message)
              : [rejectNote],
          artifacts: [],
          verification: [],
          issues: [rejectNote],
          modifiedFiles: [],
          scopeObserved: true,
          stepsExecuted: 0,
        };
        const pendingEntry = {
          reportObj: rejectReport,
          taskId: rejectedDirective.taskId,
          revision: rejectedDirective.revision,
          source: "approval_rejected",
          auditMeta: {
            approver,
            reason: rejectNote,
            violations: pendingViolations,
          },
        };

        const pauseReasons = this.#checkBudgetViolations(orch, rejectedDirective.taskId);
        if (pauseReasons.length > 0) {
          await this.#pauseWithPendingReport(orch, pauseReasons, pendingEntry);
          this.#touchUpdatedAt(orch);
          this.#persist(orch);
          return { done: true, response: this.#formatStateResponse(orch) };
        }

        this.#launchBackgroundAdvance(orch, {
          source: "approval_rejected",
          isStart: false,
          taskId: rejectedDirective.taskId,
          revision: rejectedDirective.revision,
          prompt: buildExecutorReportPrompt(orch, rejectReport),
          pendingEntry,
        });
        return { done: false };
      }

      if (action === "reconcile") {
        if (orch.state !== "needs_reconciliation") {
          throw createOrchestrationError(
            "ORCHESTRATION_INVALID_STATE",
            `Orchestration ${orchestrationId} does not need reconciliation (state=${orch.state}).`,
            { orchestrationId, state: orch.state, action }
          );
        }
        const outcomeVal = assertOptionalString(args.reconciliationOutcome, "reconciliationOutcome");
        if (!outcomeVal || !VALID_RECONCILIATION_OUTCOMES.has(outcomeVal)) {
          throw new Error(
            `reconciliationOutcome must be one of: ${[...VALID_RECONCILIATION_OUTCOMES].join(", ")}`
          );
        }
        const reconciledFiles = validateStringArray(args.modifiedFiles, "modifiedFiles", 200);
        mergeUniqueStrings(orch.recordedMutations, reconciledFiles);

        this.#recordEvent(orch, {
          type: "reconciliation_resolved",
          reconciliationOutcome: outcomeVal,
          taskId: orch.currentTask?.taskId ?? null,
          revision: orch.currentTask?.revision ?? null,
          modifiedFilesCount: reconciledFiles.length,
          note: reason,
        });

        if (outcomeVal === "not_executed") {
          if (orch.currentTask) {
            orch.currentTask.status = "in_flight";
          }
          orch.state = "awaiting_executor";
          orch.pauseReason = null;
          orch.pauseReasons = [];
          this.#clearPausedClock(orch);
        } else {
          if (orch.currentTask) {
            orch.currentTask.status = outcomeVal === "partial" ? "partial" : "completed";
          }
          orch.state = "paused";
          orch.pauseReason =
            outcomeVal === "completed"
              ? "reconciled_completed_awaiting_report"
              : "reconciled_partial_awaiting_report";
          orch.pauseReasons = [orch.pauseReason];
          this.#markPausedClock(orch);
        }
        this.#touchUpdatedAt(orch);
        this.#persist(orch);
        return { done: true, response: this.#formatStateResponse(orch) };
      }

      if (action === "resume") {
        if (orch.state === "advancing") {
          return { done: false, alreadyAdvancing: true };
        }
        if (orch.state === "needs_reconciliation") {
          throw createOrchestrationError(
            "ORCHESTRATION_NEEDS_RECONCILIATION",
            `Orchestration ${orchestrationId} is in 'needs_reconciliation' state. Run action='reconcile' first.`,
            { orchestrationId, state: orch.state, action }
          );
        }
        if (TERMINAL_ORCHESTRATION_STATES.has(orch.state)) {
          throw createOrchestrationError(
            "ORCHESTRATION_TERMINAL_STATE",
            `Cannot resume orchestration in terminal state '${orch.state}'.`,
            { orchestrationId, state: orch.state, action }
          );
        }
        if (orch.state !== "paused") {
          return { done: true, response: this.#formatStateResponse(orch) };
        }

        const extraPhases = assertOptionalInt(args.extraPhases, "extraPhases", 1, 16);
        const extraTaskRetries = assertOptionalInt(args.extraTaskRetries, "extraTaskRetries", 1, 10);
        const extraExecutorSteps = assertOptionalInt(args.extraExecutorSteps, "extraExecutorSteps", 1, 10_000);
        const extraTokens = assertOptionalInt(args.extraTokens, "extraTokens", 1_000, 10_000_000);
        const extraDurationMs = assertOptionalInt(
          args.extraDurationMs,
          "extraDurationMs",
          5_000,
          24 * 60 * 60 * 1000
        );
        const resetNoProgress = assertOptionalBoolean(args.resetNoProgress, "resetNoProgress") === true;

        const currentPauseReasons =
          Array.isArray(orch.pauseReasons) && orch.pauseReasons.length > 0
            ? orch.pauseReasons
            : orch.pauseReason
              ? [orch.pauseReason]
              : [];

        const shouldCheckBudgetOnResume =
          Boolean(orch.pendingResumeDirective) ||
          Boolean(orch.pendingResumeReport) ||
          Boolean(orch.pendingResumeStart) ||
          currentPauseReasons.some((r) => NON_PROGRESS_OR_BUDGET_REASONS.has(r));

        const activeElapsedMs = this.#getActiveElapsedMs(orch);
        const checkTaskId = orch.pendingResumeReport?.taskId ?? orch.currentTask?.taskId ?? null;
        if (shouldCheckBudgetOnResume) {
          const simBudget = {
            ...orch.budget,
            taskRetries: { ...(orch.budget.taskRetries ?? {}) },
            maxPhases: orch.budget.maxPhases + (extraPhases ?? 0),
            maxTaskRetries: orch.budget.maxTaskRetries + (extraTaskRetries ?? 0),
            ...(extraExecutorSteps !== undefined &&
            orch.budget.maxExecutorSteps !== null &&
            orch.budget.maxExecutorSteps !== undefined
              ? { maxExecutorSteps: orch.budget.maxExecutorSteps + extraExecutorSteps }
              : extraExecutorSteps !== undefined
                ? { maxExecutorSteps: (orch.budget.executorStepsUsed ?? 0) + extraExecutorSteps }
                : {}),
            ...(extraTokens !== undefined &&
            orch.budget.maxTotalTokens !== null &&
            orch.budget.maxTotalTokens !== undefined
              ? { maxTotalTokens: orch.budget.maxTotalTokens + extraTokens }
              : extraTokens !== undefined
                ? { maxTotalTokens: orch.budget.totalTokensUsed + extraTokens }
                : {}),
            ...(extraDurationMs !== undefined
              ? { maxDurationMs: Math.max(orch.budget.maxDurationMs ?? 0, activeElapsedMs) + extraDurationMs }
              : {}),
            ...(resetNoProgress ? { noProgressStreak: 0, repeatedDirectiveStreak: 0 } : {}),
          };
          const simOrch = { ...orch, budget: simBudget };
          const remainingViolations = this.#checkBudgetViolations(simOrch, checkTaskId, {
            skipPhasesCheck: Boolean(orch.pendingResumeDirective),
            activeElapsedMs,
          });
          if (remainingViolations.length > 0) {
            throw createOrchestrationError(
              "ORCHESTRATION_BUDGET_STILL_EXHAUSTED",
              `Cannot resume orchestration '${orchestrationId}': unresolved pause conditions [${remainingViolations.join(", ")}]. Provide matching extra budget parameters (e.g. extraPhases, extraTaskRetries, extraExecutorSteps, extraTokens, extraDurationMs, resetNoProgress=true) or cancel/takeover.`,
              {
                orchestrationId,
                state: orch.state,
                pauseReason: remainingViolations[0],
                pauseReasons: remainingViolations,
              }
            );
          }
        }

        // 校验通过后再正式应用扩容参数
        const budgetAdjustments = {};
        if (extraPhases !== undefined) {
          orch.budget.maxPhases += extraPhases;
          budgetAdjustments.extraPhases = extraPhases;
        }
        if (extraTaskRetries !== undefined) {
          orch.budget.maxTaskRetries += extraTaskRetries;
          budgetAdjustments.extraTaskRetries = extraTaskRetries;
        }
        if (extraExecutorSteps !== undefined) {
          orch.budget.maxExecutorSteps =
            orch.budget.maxExecutorSteps !== null && orch.budget.maxExecutorSteps !== undefined
              ? orch.budget.maxExecutorSteps + extraExecutorSteps
              : (orch.budget.executorStepsUsed ?? 0) + extraExecutorSteps;
          budgetAdjustments.extraExecutorSteps = extraExecutorSteps;
        }
        if (extraTokens !== undefined) {
          orch.budget.maxTotalTokens =
            orch.budget.maxTotalTokens !== null && orch.budget.maxTotalTokens !== undefined
              ? orch.budget.maxTotalTokens + extraTokens
              : orch.budget.totalTokensUsed + extraTokens;
          budgetAdjustments.extraTokens = extraTokens;
        }
        if (extraDurationMs !== undefined) {
          orch.budget.maxDurationMs = Math.max(orch.budget.maxDurationMs ?? 0, activeElapsedMs) + extraDurationMs;
          budgetAdjustments.extraDurationMs = extraDurationMs;
        }
        if (resetNoProgress) {
          orch.budget.noProgressStreak = 0;
          orch.budget.repeatedDirectiveStreak = 0;
          budgetAdjustments.resetNoProgress = true;
        }

        this.#clearPausedClock(orch);

        // 分支 A：暂缓派发的指令 -> 打开 session 后直接应用该指令
        if (orch.pendingResumeDirective) {
          await this.#ensureOrchestratorSession(orch, signal);
          const pendingDirective = orch.pendingResumeDirective;
          orch.pendingResumeDirective = null;
          orch.pauseReason = null;
          orch.pauseReasons = [];
          this.#recordEvent(orch, {
            type: "orchestration_resumed",
            resumedFrom: "pending_directive",
            ...(Object.keys(budgetAdjustments).length > 0 ? { budgetAdjustments } : {}),
          });
          await this.#applyDirective(orch, pendingDirective, { skipReceivedEvent: true });
          this.#touchUpdatedAt(orch);
          this.#persist(orch);
          return { done: true, response: this.#formatStateResponse(orch) };
        }

        // 分支 B：start() 因超时/异常暂停 -> 重新执行 bootstrap 后台推进
        if (orch.pendingResumeStart) {
          orch.pauseReason = null;
          orch.pauseReasons = [];
          this.#recordEvent(orch, {
            type: "orchestration_resumed",
            resumedFrom: "pending_start",
            ...(Object.keys(budgetAdjustments).length > 0 ? { budgetAdjustments } : {}),
          });
          this.#launchBackgroundAdvance(orch, {
            source: "start",
            isStart: true,
            taskId: null,
            revision: null,
            prompt: buildOrchestrationBootstrapPrompt(orch),
            pendingEntry: null,
          });
          return { done: false };
        }

        // 分支 C：已有尚未被主控消费的报告 -> 启动后台推进并在 syncWaitMs 窗口内等待新指令
        if (orch.pendingResumeReport) {
          const pending = orch.pendingResumeReport;
          orch.pauseReason = null;
          orch.pauseReasons = [];
          this.#recordEvent(orch, {
            type: "orchestration_resumed",
            resumedFrom: "pending_report",
            taskId: pending.taskId,
            revision: pending.revision,
            ...(Object.keys(budgetAdjustments).length > 0 ? { budgetAdjustments } : {}),
          });
          this.#launchBackgroundAdvance(orch, {
            source: pending.source || "resume_pending_report",
            isStart: false,
            taskId: pending.taskId,
            revision: pending.revision,
            prompt: buildExecutorReportPrompt(orch, pending.reportObj),
            pendingEntry: pending,
            reportIdempotencyKey: pending.idempotencyKey ?? null,
          });
          return { done: false, idempotencyKey: pending.idempotencyKey ?? null };
        }

        // 分支 D / E：在途任务手工 pause 恢复 -> awaiting_executor；崩溃核验 awaiting_report -> running
        await this.#ensureOrchestratorSession(orch, signal);
        orch.pauseReason = null;
        orch.pauseReasons = [];
        if (orch.currentTask && orch.currentTask.status === "in_flight") {
          orch.state = "awaiting_executor";
        } else {
          orch.state = "running";
        }
        this.#recordEvent(orch, {
          type: "orchestration_resumed",
          state: orch.state,
          ...(Object.keys(budgetAdjustments).length > 0 ? { budgetAdjustments } : {}),
        });
        this.#touchUpdatedAt(orch);
        this.#persist(orch);
        return { done: true, response: this.#formatStateResponse(orch) };
      }

      return { done: true, response: this.#formatStateResponse(orch) };
    });

    if (step.done) {
      if (step.waitForAdvance) {
        await step.waitForAdvance.catch(() => {});
        return this.#withOrchestrationLock(orchestrationId, async () => {
          const orch = this.#requireOrchestration(orchestrationId);
          return {
            ...this.#formatStateResponse(orch),
            ...(step.terminalWarning ?? {}),
          };
        });
      }
      return step.response;
    }

    await this.#awaitAdvanceOrTimeout(orchestrationId, syncWaitMs, signal);
    return this.#withOrchestrationLock(orchestrationId, async () => {
      const orch = this.#requireOrchestration(orchestrationId);
      const snap = this.#formatStateResponse(orch);
      if (step.idempotencyKey && orch.completedReports?.[step.idempotencyKey]) {
        if (!orch.completedReports[step.idempotencyKey].responseSnapshot) {
          orch.completedReports[step.idempotencyKey].responseSnapshot = snap;
          this.#persist(orch);
        }
      }
      return snap;
    });
  }

  /**
   * 获取有界事件流（超内存窗口时自动从 NDJSON 回读）及稳定 artifact / 修改文件引用。
   */
  events(params = {}) {
    const args = assertPlainObject(params);
    const orchestrationId = assertSafeId(args.orchestrationId, "orchestrationId");
    const sinceSeq = assertOptionalInt(args.sinceSeq, "sinceSeq", 0, 1_000_000) ?? 0;
    const limit = assertOptionalInt(args.limit, "limit", 1, 200) ?? 50;
    const includeEvidence = assertOptionalBoolean(args.includeEvidence, "includeEvidence") === true;

    const orch = this.#requireOrchestration(orchestrationId);
    const earliestInMemorySeq = orch.events[0]?.seq ?? orch.nextEventSeq;
    let sourceEvents = orch.events;
    if (sinceSeq + 1 < earliestInMemorySeq) {
      const diskEvents = this.#readEventsFromNdjson(orchestrationId);
      if (diskEvents.length > 0) {
        sourceEvents = diskEvents;
      }
    }

    const matching = sourceEvents.filter((e) => e.seq > sinceSeq);
    const hasMore = matching.length > limit;
    const rawSlice = matching.slice(0, limit);
    const filtered = includeEvidence
      ? rawSlice.map((evt) => {
          if (evt.type !== "executor_report_received" || !evt.taskId || !evt.revision) {
            return evt;
          }
          const saved = orch.completedReports?.[`${evt.taskId}:${evt.revision}`];
          const reportEvidence = buildBoundedReportEvidence(saved?.report);
          return reportEvidence ? { ...evt, reportEvidence } : evt;
        })
      : rawSlice;

    const eventsFile = this.#eventsFilePath(orchestrationId);
    return {
      orchestrationId: orch.orchestrationId,
      label: orch.label,
      correlationId: orch.correlationId,
      sessionId: orch.session.sessionId,
      conversationId: orch.session.conversationId,
      resolvedModel: orch.session.resolvedModel,
      resolvedEffort: orch.session.resolvedEffort,
      state: orch.state,
      latestEventSeq: orch.nextEventSeq - 1,
      earliestAvailableSeq: sourceEvents[0]?.seq ?? 1,
      hasMore,
      eventsFile,
      lastEventAt: orch.lastEventAt ?? orch.events.at(-1)?.at ?? orch.updatedAt,
      events: filtered,
      artifacts: [...orch.artifacts],
      recordedMutations: [...orch.recordedMutations],
    };
  }

  /**
   * 返回全局编排摘要（供 status 工具展示）。
   */
  snapshot() {
    this.#syncActiveFromDisk();
    const list = [];
    let activeOrchestrationId = null;
    for (const orch of this.orchestrations.values()) {
      const isActive = ACTIVE_ORCHESTRATION_STATES.has(orch.state);
      if (isActive && !activeOrchestrationId) {
        activeOrchestrationId = orch.orchestrationId;
      }
      list.push({
        orchestrationId: orch.orchestrationId,
        label: orch.label,
        correlationId: orch.correlationId,
        state: orch.state,
        pauseReason: orch.pauseReason,
        goal: orch.contract.goal,
        readOnly: orch.contract.readOnly,
        sessionId: orch.session.sessionId,
        sessionActive: orch.session.active,
        conversationId: orch.session.conversationId,
        resolvedModel: orch.session.resolvedModel,
        resolvedEffort: orch.session.resolvedEffort,
        phasesUsed: orch.budget.phasesUsed,
        maxPhases: orch.budget.maxPhases,
        executorStepsUsed: orch.budget.executorStepsUsed ?? 0,
        maxExecutorSteps: orch.budget.maxExecutorSteps ?? null,
        recordedMutationsCount: orch.recordedMutations.length,
        lastEventAt: orch.lastEventAt ?? orch.events.at(-1)?.at ?? orch.updatedAt,
        updatedAt: orch.updatedAt,
      });
    }

    return {
      allowOrchestration: this.config.allowOrchestration !== false,
      activeCount: list.filter((o) => ACTIVE_ORCHESTRATION_STATES.has(o.state)).length,
      maxActiveOrchestrations: this.config.maxActiveOrchestrations,
      activeOrchestrationId,
      orchestrations: list,
    };
  }

  /**
   * 进程关闭时安全落盘并释放主控 warm session。
   */
  async shutdown() {
    for (const active of this.activeAdvances.values()) {
      active.abortController.abort(new Error("Orchestration manager shutting down"));
    }
    const pending = [...this.activeAdvances.values()].map((a) => a.promise);
    if (pending.length > 0) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 2_500);
          t.unref?.();
        }),
      ]);
    }
    for (const orch of this.orchestrations.values()) {
      if (orch.session.active && orch.session.sessionId) {
        await this.#releaseSession(orch, "shutdown");
      }
      this.#persist(orch);
    }
  }

  #resolveSyncWaitMs(rawVal) {
    const parsed = assertOptionalInt(rawVal, "syncWaitMs", 0, 300_000);
    if (parsed !== undefined) return parsed;
    return this.config.defaultOrchSyncWaitMs ?? 42_000;
  }

  #buildIdempotentReplayResponse(orch, idempotencyKey, saved) {
    const live = this.#formatStateResponse(orch);
    return {
      ...live,
      idempotentReplay: true,
      idempotencyKey,
      replayedAt: new Date().toISOString(),
      originalOutcome: {
        recordedAt: saved.recordedAt ?? null,
        state: saved.responseSnapshot?.state ?? null,
        pauseReason: saved.responseSnapshot?.pauseReason ?? null,
        phasesUsed: saved.responseSnapshot?.budget?.phasesUsed ?? null,
        nextTaskId: saved.responseSnapshot?.currentDirective?.taskId ?? null,
        updatedAt: saved.responseSnapshot?.updatedAt ?? null,
      },
    };
  }

  #markPausedClock(orch) {
    if (orch.pausedAtMs === null || orch.pausedAtMs === undefined) {
      orch.pausedAtMs = Date.now();
    }
  }

  #clearPausedClock(orch) {
    if (typeof orch.pausedAtMs === "number") {
      orch.pausedDurationMs = (orch.pausedDurationMs ?? 0) + Math.max(0, Date.now() - orch.pausedAtMs);
      orch.pausedAtMs = null;
    }
  }

  #getActiveElapsedMs(orch) {
    const now = Date.now();
    const ongoingPause = typeof orch.pausedAtMs === "number" ? Math.max(0, now - orch.pausedAtMs) : 0;
    const totalPaused = (orch.pausedDurationMs ?? 0) + ongoingPause;
    return Math.max(0, now - orch.createdAtMs - totalPaused);
  }

  #captureInitialReportSnapshot(orch, idempotencyKey) {
    if (
      idempotencyKey &&
      orch.completedReports?.[idempotencyKey] &&
      !orch.completedReports[idempotencyKey].responseSnapshot
    ) {
      orch.completedReports[idempotencyKey].responseSnapshot = this.#formatStateResponse(orch);
      return true;
    }
    return false;
  }

  #launchBackgroundAdvance(orch, spec) {
    const id = orch.orchestrationId;
    this.#clearPausedClock(orch);
    orch.state = "advancing";
    orch.pauseReason = null;
    orch.pauseReasons = [];
    orch.advancingMeta = {
      startedAt: new Date().toISOString(),
      source: spec.source,
      taskId: spec.taskId ?? null,
      revision: spec.revision ?? null,
    };
    this.#touchUpdatedAt(orch);
    this.#persist(orch);

    const abortController = new AbortController();
    const entry = {
      orchestrationId: id,
      source: spec.source,
      abortController,
      waiters: new Set(),
      terminalError: null,
      promise: null,
    };

    entry.promise = (async () => {
      try {
        if (
          spec.pendingEntry?.source &&
          spec.pendingEntry.source !== "executor_report" &&
          !spec.pendingEntry.syntheticRecorded
        ) {
          spec.pendingEntry.syntheticRecorded = true;
          this.#recordEvent(orch, {
            type: "synthetic_report_dispatched",
            source: spec.pendingEntry.source,
            taskId: spec.pendingEntry.reportObj.taskId,
            revision: spec.pendingEntry.reportObj.revision,
            status: spec.pendingEntry.reportObj.status,
            ...(spec.pendingEntry.auditMeta ?? {}),
            reportSummary: sanitizeAuditText(spec.pendingEntry.reportObj.summary, 300),
            reportSha256: computeReportPayloadHash(spec.pendingEntry.reportObj),
            evidenceSha256: computeEvidenceHash(spec.pendingEntry.reportObj),
          });
        }

        await this.#ensureOrchestratorSession(orch, abortController.signal);
        if (abortController.signal.aborted) {
          return;
        }
        const outcome = await this.#requestDirectiveWithRepair(orch, spec.prompt, abortController.signal);

        await this.#withOrchestrationLock(id, async () => {
          if (abortController.signal.aborted || TERMINAL_ORCHESTRATION_STATES.has(orch.state) || orch.state !== "advancing") {
            return;
          }
          orch.advancingMeta = null;

          if (!outcome.ok) {
            orch.state = "paused";
            orch.pauseReason = "schema_validation_failed";
            orch.pauseReasons = ["schema_validation_failed"];
            this.#markPausedClock(orch);
            if (spec.isStart) {
              orch.pendingResumeStart = true;
            } else {
              orch.pendingResumeReport = spec.pendingEntry ?? null;
            }
            orch.lastErrorSummary = outcome.errorSummary;
            this.#recordEvent(orch, {
              type: "schema_validation_failed",
              errors: outcome.errors,
              rawExcerpt: outcome.rawExcerpt,
            });
            await this.#releaseSession(orch, "schema_validation_failed");
            this.#touchUpdatedAt(orch);
            this.#captureInitialReportSnapshot(orch, spec.reportIdempotencyKey);
            this.#persist(orch);
            return;
          }

          const nextDirective = outcome.directive;
          const directiveFp = computeDirectiveFingerprint(nextDirective);
          if (
            !spec.isStart &&
            nextDirective.status === "continue" &&
            orch.lastDirectiveFingerprint &&
            orch.lastDirectiveFingerprint === directiveFp
          ) {
            orch.budget.repeatedDirectiveStreak = (orch.budget.repeatedDirectiveStreak ?? 0) + 1;
            if (orch.budget.repeatedDirectiveStreak >= orch.budget.maxNoProgressRounds) {
              orch.lastErrorSummary = "Orchestrator emitted repeated identical directives without progress.";
              await this.#pauseWithPendingReport(orch, ["no_progress_detected"], spec.pendingEntry ?? null);
              this.#touchUpdatedAt(orch);
              this.#captureInitialReportSnapshot(orch, spec.reportIdempotencyKey);
              this.#persist(orch);
              return;
            }
          } else if (!spec.isStart) {
            orch.budget.repeatedDirectiveStreak = 0;
          }

          orch.budget.phasesUsed += 1;

          // F3 + P1-4：所有非终态新指令在派发前均执行 token / duration 预算门禁
          if (nextDirective.status !== "done" && nextDirective.status !== "blocked") {
            const turnViolations = this.#checkBudgetViolations(orch, null, { skipPhasesCheck: true });
            if (turnViolations.length > 0) {
              orch.lastDirectiveFingerprint = directiveFp;
              this.#recordEvent(orch, {
                type: "directive_received",
                taskId: nextDirective.taskId,
                revision: nextDirective.revision,
                status: nextDirective.status,
                phase: nextDirective.phase,
                permissions: nextDirective.permissions,
              });
              orch.pendingResumeReport = null;
              orch.pendingResumeStart = false;
              orch.pendingResumeDirective = nextDirective;
              orch.currentTask = {
                taskId: nextDirective.taskId,
                revision: nextDirective.revision,
                phase: nextDirective.phase,
                status: "paused_before_dispatch",
                directive: null,
                policyCheck: null,
                dispatchedAt: null,
              };
              orch.state = "paused";
              orch.pauseReason = turnViolations[0];
              orch.pauseReasons = turnViolations;
              this.#markPausedClock(orch);
              orch.lastErrorSummary = `Orchestrator turn exceeded budget (${turnViolations.join(", ")}).`;
              this.#recordEvent(orch, {
                type: "orchestration_paused",
                reason: turnViolations[0],
                reasons: turnViolations,
                phasesUsed: orch.budget.phasesUsed,
                totalTokensUsed: orch.budget.totalTokensUsed,
                elapsedMs: this.#getActiveElapsedMs(orch),
              });
              await this.#releaseSession(orch, turnViolations[0]);
              this.#touchUpdatedAt(orch);
              this.#captureInitialReportSnapshot(orch, spec.reportIdempotencyKey);
              this.#persist(orch);
              return;
            }
          }

          orch.pendingResumeReport = null;
          orch.pendingResumeStart = false;
          await this.#applyDirective(orch, nextDirective);
          this.#touchUpdatedAt(orch);
          this.#captureInitialReportSnapshot(orch, spec.reportIdempotencyKey);
          this.#persist(orch);
        });
      } catch (err) {
        entry.terminalError = err;
        await this.#withOrchestrationLock(id, async () => {
          if (TERMINAL_ORCHESTRATION_STATES.has(orch.state) || orch.state === "paused") {
            return;
          }
          this.#flushPendingOpenedEvent(orch);
          orch.advancingMeta = null;
          const isTimeoutOrAbort =
            err?.name === "AbortError" || /timed out|aborted/i.test(err?.message || "");
          const failReason = spec.isStart
            ? "start_error"
            : isTimeoutOrAbort
              ? "orchestrator_turn_timeout"
              : "orchestrator_turn_error";
          orch.state = "paused";
          orch.pauseReason = failReason;
          orch.pauseReasons = [failReason];
          this.#markPausedClock(orch);
          if (spec.isStart) {
            orch.pendingResumeStart = true;
          } else {
            orch.pendingResumeReport = spec.pendingEntry ?? null;
          }
          orch.lastErrorSummary = err.message;
          this.#recordEvent(orch, { type: "error", message: err.message });
          this.#recordEvent(orch, {
            type: "orchestration_paused",
            reason: failReason,
            reasons: [failReason],
          });
          await this.#releaseSession(orch, failReason);
          this.#touchUpdatedAt(orch);
          this.#captureInitialReportSnapshot(orch, spec.reportIdempotencyKey);
          this.#persist(orch);
        });
      } finally {
        if (this.activeAdvances.get(id) === entry) {
          this.activeAdvances.delete(id);
        }
        for (const w of entry.waiters) {
          w();
        }
        entry.waiters.clear();
      }
    })();

    this.activeAdvances.set(id, entry);
    return entry;
  }

  async #awaitAdvanceOrTimeout(orchestrationId, waitMs, externalSignal) {
    const active = this.activeAdvances.get(orchestrationId);
    if (!active) {
      return { completed: true, source: null, terminalError: null };
    }
    if (externalSignal?.aborted) {
      return { completed: false, source: active.source, terminalError: null };
    }

    let settled = false;
    await new Promise((resolve) => {
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        active.waiters.delete(done);
        if (externalSignal) {
          externalSignal.removeEventListener("abort", done);
        }
        resolve();
      };

      active.waiters.add(done);
      active.promise.then(done, done);
      if (externalSignal) {
        externalSignal.addEventListener("abort", done, { once: true });
      }
      if (waitMs > 0) {
        timer = setTimeout(done, waitMs);
        timer.unref?.();
      }
    });

    const stillActive = this.activeAdvances.get(orchestrationId) === active;
    return {
      completed: !stillActive,
      source: active.source,
      terminalError: active.terminalError,
    };
  }

  #prepareIndependentReviewAdvance(orch, rawReview) {
    if (!rawReview || typeof rawReview !== "object" || Array.isArray(rawReview)) {
      throw new Error("independentReview must be an object");
    }
    const reviewConversationId = assertSafeId(
      rawReview.reviewConversationId,
      "independentReview.reviewConversationId"
    );
    const verdict = assertOptionalString(rawReview.verdict, "independentReview.verdict");
    if (!verdict || !["approve", "comment", "request_changes"].includes(verdict)) {
      throw new Error("independentReview.verdict must be 'approve', 'comment', or 'request_changes'");
    }
    const p0Count = assertOptionalInt(rawReview.p0Count, "independentReview.p0Count", 0, 1000) ?? 0;
    const p1Count = assertOptionalInt(rawReview.p1Count, "independentReview.p1Count", 0, 1000) ?? 0;
    const p2Count = assertOptionalInt(rawReview.p2Count, "independentReview.p2Count", 0, 1000) ?? 0;
    const verifiedByExecutor =
      assertOptionalBoolean(rawReview.verifiedByExecutor, "independentReview.verifiedByExecutor") ?? false;
    const summary = assertNonEmptyString(rawReview.summary, "independentReview.summary", 50_000);
    const reviewModel = assertOptionalString(rawReview.reviewModel, "independentReview.reviewModel") ?? null;

    const reviewObj = {
      reviewConversationId,
      reviewModel,
      verdict,
      p0Count,
      p1Count,
      p2Count,
      verifiedByExecutor,
      summary,
    };
    const incomingReviewHash = computeReviewPayloadHash(reviewObj);
    orch.completedReviews = orch.completedReviews ?? {};
    if (Object.hasOwn(orch.completedReviews, reviewConversationId)) {
      const saved = orch.completedReviews[reviewConversationId];
      if (saved.payloadHash === incomingReviewHash) {
        return {
          done: true,
          response: this.#buildIdempotentReplayResponse(orch, `review:${reviewConversationId}`, saved),
        };
      }
      throw createOrchestrationError(
        "ORCHESTRATION_IDEMPOTENCY_CONFLICT",
        `Idempotency conflict for independentReview '${reviewConversationId}': payload differs from the previously recorded review.`,
        {
          orchestrationId: orch.orchestrationId,
          reviewConversationId,
          state: orch.state,
          expectedPayloadHash: saved.payloadHash,
          receivedPayloadHash: incomingReviewHash,
        }
      );
    }

    if (TERMINAL_ORCHESTRATION_STATES.has(orch.state)) {
      throw createOrchestrationError(
        "ORCHESTRATION_TERMINAL_STATE",
        `Orchestration ${orch.orchestrationId} is already in terminal state '${orch.state}'.`,
        { orchestrationId: orch.orchestrationId, state: orch.state }
      );
    }
    if (orch.state === "needs_reconciliation") {
      throw createOrchestrationError(
        "ORCHESTRATION_NEEDS_RECONCILIATION",
        `Orchestration ${orch.orchestrationId} requires reconciliation before submitting independentReview.`,
        { orchestrationId: orch.orchestrationId, state: orch.state }
      );
    }
    if (orch.state === "advancing") {
      throw createOrchestrationError(
        "ORCHESTRATION_ADVANCING",
        `Orchestration ${orch.orchestrationId} is currently advancing in the background.`,
        { orchestrationId: orch.orchestrationId, state: orch.state }
      );
    }
    if (orch.state !== "awaiting_independent_review") {
      throw createOrchestrationError(
        "ORCHESTRATION_INVALID_STATE",
        `Orchestration ${orch.orchestrationId} is not awaiting independentReview (state=${orch.state}).`,
        { orchestrationId: orch.orchestrationId, state: orch.state }
      );
    }
    if (orch.session.conversationId && reviewConversationId === orch.session.conversationId) {
      throw createOrchestrationError(
        "ORCHESTRATION_REVIEW_CONVERSATION_REUSED",
        "Independent review MUST NOT reuse the orchestrator's conversationId. Run a fresh `review` session.",
        { orchestrationId: orch.orchestrationId, reviewConversationId }
      );
    }
    if (!verifiedByExecutor) {
      throw new Error(
        "independentReview.verifiedByExecutor must be true: the caller/executor must verify review findings locally before submitting."
      );
    }

    const passed = p0Count === 0 && verdict !== "request_changes";
    orch.independentReview = {
      required: orch.contract.requireIndependentReview,
      status: passed ? "passed" : "failed",
      record: {
        ...reviewObj,
        submittedAt: new Date().toISOString(),
      },
    };

    this.#recordEvent(orch, {
      type: "independent_review_recorded",
      passed,
      reviewConversationId,
      verdict,
      p0Count,
      p1Count,
      p2Count,
    });

    const idempKey = `review:${reviewConversationId}`;
    orch.completedReviews[reviewConversationId] = {
      review: reviewObj,
      payloadHash: incomingReviewHash,
      responseSnapshot: null,
      recordedAt: new Date().toISOString(),
    };

    if (passed) {
      const finishedAt = new Date().toISOString();
      orch.state = "completed";
      orch.pauseReason = null;
      orch.pauseReasons = [];
      orch.finishedAt = finishedAt;
      this.#recordEvent(orch, {
        type: "orchestration_completed",
        ...this.#buildTerminalEventMeta(orch, "completed_after_independent_review", finishedAt),
      });
      return {
        done: true,
        finalizeAsync: async () => {
          await this.#releaseSession(orch, "completed_after_independent_review");
          this.#touchUpdatedAt(orch);
          const snap = this.#formatStateResponse(orch);
          orch.completedReviews[reviewConversationId].responseSnapshot = snap;
          this.#persist(orch);
          return snap;
        },
      };
    }

    // 独立审查未通过：检查预算 -> 启动后台 advancing
    const reviewTaskId = orch.currentTask?.taskId || "independent-review";
    const reviewRevision = (orch.currentTask?.revision ?? 0) + 1;
    const feedbackReport = {
      taskId: reviewTaskId,
      revision: reviewRevision,
      status: "rejected",
      summary: `Independent review (${reviewConversationId}) did not pass (verdict=${verdict}, P0=${p0Count}, P1=${p1Count}): ${summary}`,
      evidence: [summary],
      artifacts: [],
      verification: ["independent review verification"],
      issues: [`verdict=${verdict}`, `P0=${p0Count}`, `P1=${p1Count}`],
      modifiedFiles: [],
      scopeObserved: true,
      stepsExecuted: 0,
    };
    const pendingEntry = {
      reportObj: feedbackReport,
      taskId: reviewTaskId,
      revision: reviewRevision,
      source: "independent_review_failed",
      auditMeta: {
        reviewConversationId,
        verdict,
        p0Count,
        p1Count,
      },
    };

    const pauseReasons = this.#checkBudgetViolations(orch, reviewTaskId);
    if (pauseReasons.length > 0) {
      return {
        done: true,
        finalizeAsync: async () => {
          await this.#pauseWithPendingReport(orch, pauseReasons, pendingEntry);
          this.#touchUpdatedAt(orch);
          const snap = this.#formatStateResponse(orch);
          orch.completedReviews[reviewConversationId].responseSnapshot = snap;
          this.#persist(orch);
          return snap;
        },
      };
    }

    this.#launchBackgroundAdvance(orch, {
      source: "independent_review_failed",
      isStart: false,
      taskId: reviewTaskId,
      revision: reviewRevision,
      prompt: buildExecutorReportPrompt(orch, feedbackReport),
      pendingEntry,
    });
    return { done: false, reviewId: reviewConversationId, idempotencyKey: idempKey };
  }

  async #ensureOrchestratorSession(orch, signal) {
    if (orch.session.active && orch.session.sessionId) {
      const snap = this.sessionManager.snapshot();
      const alive = snap.sessions.some((s) => s.sessionId === orch.session.sessionId);
      if (alive) {
        return orch.session.sessionId;
      }
      orch.session.active = false;
      orch.session.sessionId = null;
    }

    const openParams = {
      cwd: orch.contract.cwd,
      addDirs: orch.contract.addDirs,
      label: orch.label || orch.orchestrationId,
      correlationId: orch.correlationId || orch.orchestrationId,
      ...(orch.session.conversationId ? { conversationId: orch.session.conversationId } : {}),
      ...(orch.session.requestedModel ? { model: orch.session.requestedModel } : {}),
      ...(orch.session.requestedEffort ? { effort: orch.session.requestedEffort } : {}),
      ...(orch.session.agent ? { agent: orch.session.agent } : {}),
      jsonSchema: ORCH_DIRECTIVE_JSON_SCHEMA,
    };

    const isReconnecting = Boolean(orch.session.conversationId);
    const opened = await this.sessionManager.open(openParams, signal, {
      readOnlyPlan: true,
      owner: "orchestration",
      orchestrationId: orch.orchestrationId,
    });

    if (signal?.aborted) {
      await this.sessionManager.close(opened.sessionId, "aborted_before_attach").catch(() => {});
      const abortErr = new Error("Orchestrator session aborted before attach");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    const securitySnapshot = buildEffectiveSecuritySnapshot(orch.contract, opened.effective);
    orch.session.sessionId = opened.sessionId;
    orch.session.conversationId = opened.conversationId || orch.session.conversationId;
    orch.session.resolvedModel = opened.resolvedModel;
    orch.session.resolvedModelLabel = opened.resolvedModelLabel;
    orch.session.resolvedEffort = opened.resolvedEffort;
    orch.session.effectiveSecurity = securitySnapshot;
    orch.session.active = true;
    orch.session.reconnectBaselineTokens = isReconnecting
      ? orch.session.lastConversationCumulativeTokens ?? 0
      : 0;

    const openedMeta = {
      sessionId: opened.sessionId,
      resolvedModel: opened.resolvedModel,
      resolvedEffort: opened.resolvedEffort,
      security: securitySnapshot,
    };
    if (orch.session.conversationId) {
      this.#recordEvent(orch, {
        type: "orchestrator_session_opened",
        sessionId: openedMeta.sessionId,
        conversationId: orch.session.conversationId,
        resolvedModel: openedMeta.resolvedModel,
        resolvedEffort: openedMeta.resolvedEffort,
        security: openedMeta.security,
      });
    } else {
      // agy 1.5.25 冷启动 stream-json 在首轮消息前可能尚未吐出 init.conversation_id，待首个 turn 返回后补全再落盘
      orch.session.pendingOpenedEvent = openedMeta;
    }

    return opened.sessionId;
  }

  #flushPendingOpenedEvent(orch) {
    const pending = orch.session?.pendingOpenedEvent;
    if (!pending) return;
    delete orch.session.pendingOpenedEvent;
    this.#recordEvent(orch, {
      type: "orchestrator_session_opened",
      sessionId: pending.sessionId,
      conversationId: orch.session.conversationId || "",
      resolvedModel: pending.resolvedModel,
      resolvedEffort: pending.resolvedEffort,
      ...(pending.security ? { security: pending.security } : {}),
    });
  }

  async #releaseSession(orch, reason) {
    this.#flushPendingOpenedEvent(orch);
    if (orch.session.sessionId) {
      const sid = orch.session.sessionId;
      orch.session.active = false;
      orch.session.sessionId = null;
      const closedAt = new Date().toISOString();
      try {
        const closeRes = await this.sessionManager.close(sid, `orchestration_${reason}`);
        const closeOk = closeRes?.closed !== false;
        if (closeOk) {
          this.#recordEvent(orch, {
            type: "orchestrator_session_closed",
            sessionId: sid,
            reason,
            closed: true,
            closeReason: closeRes?.reason ?? `orchestration_${reason}`,
            exitCode: closeRes?.exitCode ?? null,
            closedAt,
          });
        } else {
          const msg = `Session close returned closed=false (reason=${closeRes?.reason ?? "unknown"})`;
          orch.lastErrorSummary = msg;
          this.#recordEvent(orch, {
            type: "orchestrator_session_close_failed",
            sessionId: sid,
            reason,
            closed: false,
            error: msg,
            closedAt,
          });
        }
      } catch (err) {
        const msg = err?.message ?? String(err);
        orch.lastErrorSummary = `Failed to close orchestrator session ${sid}: ${msg}`;
        this.#recordEvent(orch, {
          type: "orchestrator_session_close_failed",
          sessionId: sid,
          reason,
          closed: false,
          error: msg,
          closedAt,
        });
      }
    } else {
      orch.session.active = false;
    }
  }

  async #requestDirectiveWithRepair(orch, prompt, signal) {
    const firstTurn = await this.sessionManager.send(
      { sessionId: orch.session.sessionId, prompt },
      signal,
      { returnRawOnStructured: true, skipAutoRetry: true, skipStructuredGate: true }
    );
    this.#accumulateTurnUsage(orch, firstTurn);

    const firstAttempt = this.#parseAndValidateTurn(firstTurn, orch.orchestrationId);
    if (firstAttempt.ok) {
      return firstAttempt;
    }

    // 仅允许 1 次自动纠错重试；仍失败则暂停并保留原始错误摘要
    this.#recordEvent(orch, {
      type: "schema_repair_retry",
      errors: firstAttempt.errors,
    });

    const repairPrompt = buildSchemaRepairPrompt(
      firstAttempt.errors,
      firstAttempt.rawExcerpt,
      orch.orchestrationId
    );
    const secondTurn = await this.sessionManager.send(
      { sessionId: orch.session.sessionId, prompt: repairPrompt },
      signal,
      { returnRawOnStructured: true, skipAutoRetry: true, skipStructuredGate: true }
    );
    this.#accumulateTurnUsage(orch, secondTurn);

    const secondAttempt = this.#parseAndValidateTurn(secondTurn, orch.orchestrationId);
    if (secondAttempt.ok) {
      return secondAttempt;
    }

    return {
      ok: false,
      errors: secondAttempt.errors,
      rawExcerpt: secondAttempt.rawExcerpt,
      errorSummary: `Schema validation failed after 1 auto-repair retry: ${secondAttempt.errors.join("; ")}`,
    };
  }

  #parseAndValidateTurn(turnResult, expectedOrchestrationId) {
    const extracted = extractDirectiveFromTurn(turnResult);
    if (!extracted.parsed) {
      return {
        ok: false,
        errors: [extracted.parseError],
        rawExcerpt: extracted.rawExcerpt,
      };
    }

    const validation = validateDirective(extracted.parsed, expectedOrchestrationId);
    if (!validation.valid) {
      return {
        ok: false,
        errors: validation.errors,
        rawExcerpt: JSON.stringify(extracted.parsed).slice(0, 600),
      };
    }

    return {
      ok: true,
      directive: validation.directive,
    };
  }

  #accumulateTurnUsage(orch, turnResult) {
    if (turnResult.conversationId) {
      orch.session.conversationId = turnResult.conversationId;
    }
    this.#flushPendingOpenedEvent(orch);
    const turnTotal = turnResult?.turnUsage?.total_tokens ?? turnResult?.usage?.total_tokens ?? 0;
    const cumTotal = turnResult?.cumulativeUsage?.total_tokens ?? null;
    const baseline = orch.session.reconnectBaselineTokens ?? 0;

    let delta = typeof turnTotal === "number" && turnTotal > 0 ? turnTotal : 0;
    // P1-5：重连已有 conversationId 的首轮，若 CLI 返回的是跨进程会话历史累计值（> baseline），仅累加增量差
    if (
      (turnResult?.cumulativeTurns ?? 1) === 1 &&
      baseline > 0 &&
      typeof cumTotal === "number" &&
      cumTotal > baseline
    ) {
      delta = cumTotal - baseline;
    }

    if (delta > 0) {
      orch.budget.totalTokensUsed += delta;
      orch.session.lastConversationCumulativeTokens =
        typeof cumTotal === "number" && cumTotal > (orch.session.lastConversationCumulativeTokens ?? 0)
          ? cumTotal
          : (orch.session.lastConversationCumulativeTokens ?? 0) + delta;
    }
  }

  async #pauseWithPendingReport(orch, pauseReasons, pendingEntry) {
    const reasons = Array.isArray(pauseReasons) && pauseReasons.length > 0 ? pauseReasons : ["paused"];
    orch.state = "paused";
    orch.pauseReason = reasons[0];
    orch.pauseReasons = reasons;
    this.#markPausedClock(orch);
    orch.pendingResumeReport = pendingEntry ?? null;
    this.#recordEvent(orch, {
      type: "orchestration_paused",
      reason: reasons[0],
      reasons,
      phasesUsed: orch.budget.phasesUsed,
      executorStepsUsed: orch.budget.executorStepsUsed ?? 0,
      totalTokensUsed: orch.budget.totalTokensUsed,
      noProgressStreak: orch.budget.noProgressStreak,
      repeatedDirectiveStreak: orch.budget.repeatedDirectiveStreak ?? 0,
    });
    await this.#releaseSession(orch, reasons[0]);
  }

  async #applyDirective(orch, directive, options = {}) {
    orch.lastDirectiveFingerprint = computeDirectiveFingerprint(directive);
    if (!options.skipReceivedEvent) {
      this.#recordEvent(orch, {
        type: "directive_received",
        taskId: directive.taskId,
        revision: directive.revision,
        status: directive.status,
        phase: directive.phase,
        permissions: directive.permissions,
      });
    }

    if (directive.status === "blocked") {
      const finishedAt = new Date().toISOString();
      orch.currentTask = {
        taskId: directive.taskId,
        revision: directive.revision,
        phase: directive.phase,
        status: "blocked",
        directive,
        policyCheck: { allowed: true, violations: [] },
        dispatchedAt: finishedAt,
      };
      orch.state = "blocked";
      orch.pauseReason = directive.rationale || directive.instruction;
      orch.pauseReasons = [];
      orch.finishedAt = finishedAt;
      this.#recordEvent(orch, {
        type: "orchestration_blocked",
        ...this.#buildTerminalEventMeta(orch, orch.pauseReason, finishedAt),
      });
      await this.#releaseSession(orch, "blocked");
      return;
    }

    if (directive.status === "done") {
      const finishedAt = new Date().toISOString();
      orch.currentTask = {
        taskId: directive.taskId,
        revision: directive.revision,
        phase: directive.phase,
        status: "completed",
        directive,
        policyCheck: { allowed: true, violations: [] },
        dispatchedAt: finishedAt,
      };

      const needsIndependentReview =
        orch.contract.requireIndependentReview &&
        orch.recordedMutations.length > 0 &&
        orch.independentReview.status !== "passed";

      if (needsIndependentReview) {
        orch.state = "awaiting_independent_review";
        orch.pauseReason = null;
        orch.pauseReasons = [];
        orch.independentReview.status = "pending";
        this.#recordEvent(orch, {
          type: "independent_review_required",
          recordedMutations: [...orch.recordedMutations],
        });
        return;
      }

      orch.state = "completed";
      orch.pauseReason = null;
      orch.pauseReasons = [];
      orch.finishedAt = finishedAt;
      this.#recordEvent(orch, {
        type: "orchestration_completed",
        ...this.#buildTerminalEventMeta(orch, "directive_done", finishedAt),
      });
      await this.#releaseSession(orch, "completed");
      return;
    }

    // continue 或 needsApproval：必须通过本地权限与范围策略校验
    const policy = evaluateDirectivePolicy(directive, orch.contract);
    if (!policy.allowed) {
      orch.state = "awaiting_approval";
      orch.pauseReason = policy.violations.map((v) => v.code).join(",");
      orch.pauseReasons = policy.violations.map((v) => v.code);
      this.#markPausedClock(orch);
      orch.pendingApproval = {
        required: true,
        reason: policy.violations.map((v) => v.message).join("; "),
        violations: policy.violations,
        directive,
        requestedAt: new Date().toISOString(),
      };
      orch.currentTask = {
        taskId: directive.taskId,
        revision: directive.revision,
        phase: directive.phase,
        status: "awaiting_approval",
        directive,
        policyCheck: policy,
        dispatchedAt: null,
      };
      this.#recordEvent(orch, {
        type: "approval_required",
        taskId: directive.taskId,
        revision: directive.revision,
        violations: policy.violations,
      });
      return;
    }

    // 合法阶段任务：先记录在途意图（落盘由外层保证），再交给执行器执行
    orch.pendingApproval = null;
    orch.state = "awaiting_executor";
    orch.pauseReason = null;
    orch.pauseReasons = [];
    orch.currentTask = {
      taskId: directive.taskId,
      revision: directive.revision,
      phase: directive.phase,
      status: "in_flight",
      directive,
      policyCheck: policy,
      dispatchedAt: new Date().toISOString(),
    };
  }

  #checkBudgetViolations(orch, taskId, options = {}) {
    const reasons = [];
    if (!options.skipPhasesCheck && orch.budget.phasesUsed >= orch.budget.maxPhases) {
      reasons.push("budget_phases_exhausted");
    }
    if (taskId && (orch.budget.taskRetries?.[taskId] ?? 0) > orch.budget.maxTaskRetries) {
      reasons.push("budget_task_retries_exhausted");
    }
    if (
      orch.budget.noProgressStreak >= orch.budget.maxNoProgressRounds ||
      (orch.budget.repeatedDirectiveStreak ?? 0) >= orch.budget.maxNoProgressRounds
    ) {
      reasons.push("no_progress_detected");
    }
    if (
      orch.budget.maxTotalTokens !== null &&
      orch.budget.maxTotalTokens !== undefined &&
      orch.budget.totalTokensUsed >= orch.budget.maxTotalTokens
    ) {
      reasons.push("budget_tokens_exhausted");
    }
    if (
      orch.budget.maxDurationMs !== null &&
      orch.budget.maxDurationMs !== undefined &&
      (options.activeElapsedMs ?? this.#getActiveElapsedMs(orch)) >= orch.budget.maxDurationMs
    ) {
      reasons.push("budget_duration_exhausted");
    }
    if (
      orch.budget.maxExecutorSteps !== null &&
      orch.budget.maxExecutorSteps !== undefined &&
      (orch.budget.executorStepsUsed ?? 0) >= orch.budget.maxExecutorSteps
    ) {
      reasons.push("budget_executor_steps_exhausted");
    }
    return reasons;
  }

  #requireOrchestration(orchestrationId) {
    let orch = this.orchestrations.get(orchestrationId);
    if (!orch) {
      orch = this.#loadFromDisk(orchestrationId);
    } else if (!this.activeAdvances.has(orchestrationId)) {
      // P1-7：多客户端/多实例共享目录时，若磁盘文件 mtimeMs 与 stateVersion 更新于内存则自动刷新
      const file = this.#stateFilePath(orchestrationId);
      try {
        const stat = fs.statSync(file);
        const prevMeta = this.fileMeta.get(orchestrationId);
        if (!prevMeta || stat.mtimeMs > prevMeta.mtimeMs) {
          const diskParsed = JSON.parse(fs.readFileSync(file, "utf8"));
          if (
            diskParsed &&
            diskParsed.orchestrationId === orchestrationId &&
            (diskParsed.stateVersion ?? 0) > (orch.stateVersion ?? 0)
          ) {
            this.#reconcileLoadedState(diskParsed);
            this.orchestrations.set(orchestrationId, diskParsed);
            this.fileMeta.set(orchestrationId, {
              mtimeMs: stat.mtimeMs,
              stateVersion: diskParsed.stateVersion ?? 0,
            });
            orch = diskParsed;
          }
        }
      } catch {
        // 忽略并发读取暂态异常
      }
    }
    if (!orch) {
      throw createOrchestrationError(
        "ORCHESTRATION_NOT_FOUND",
        `Orchestration not found: ${orchestrationId}`,
        { orchestrationId }
      );
    }
    return orch;
  }

  #listActiveOrchestrations() {
    const active = [];
    for (const orch of this.orchestrations.values()) {
      if (ACTIVE_ORCHESTRATION_STATES.has(orch.state)) {
        active.push(orch);
      }
    }
    return active;
  }

  #ensureStateDir() {
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
  }

  #stateFilePath(orchestrationId) {
    return path.join(this.stateDir, `${orchestrationId}.json`);
  }

  #eventsFilePath(orchestrationId) {
    return path.join(this.stateDir, `${orchestrationId}.events.ndjson`);
  }

  async #withOrchestrationLock(orchestrationId, fn) {
    const prev = this.operationQueues.get(orchestrationId) ?? Promise.resolve();
    let releaseCurrent;
    const current = new Promise((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = prev.then(() => current, () => current);
    this.operationQueues.set(orchestrationId, tail);

    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      releaseCurrent();
      if (this.operationQueues.get(orchestrationId) === tail) {
        this.operationQueues.delete(orchestrationId);
      }
    }
  }

  #buildTerminalEventMeta(orch, reason, finishedAt) {
    const rejectedCount = orch.rejectedApprovalsCount ?? 0;
    return {
      outcome: orch.state,
      reason,
      finishedAt,
      finalTaskId: orch.currentTask?.taskId ?? null,
      finalRevision: orch.currentTask?.revision ?? null,
      phasesUsed: orch.budget.phasesUsed,
      executorStepsUsed: orch.budget.executorStepsUsed ?? 0,
      totalTokensUsed: orch.budget.totalTokensUsed,
      recordedMutationsCount: orch.recordedMutations.length,
      rejectedApprovalsCount: rejectedCount,
      ...(orch.state === "completed" && rejectedCount > 0
        ? { completedAfterApprovalRejection: true }
        : {}),
    };
  }

  #touchUpdatedAt(orch) {
    const nowIso = new Date().toISOString();
    const floor = orch.lastEventAt || orch.updatedAt || nowIso;
    orch.updatedAt = nowIso >= floor ? nowIso : floor;
    return orch.updatedAt;
  }

  #persist(orch) {
    this.#ensureStateDir();
    if (!orch.updatedAt || (orch.lastEventAt && orch.updatedAt < orch.lastEventAt)) {
      this.#touchUpdatedAt(orch);
    }
    orch.stateVersion = (orch.stateVersion ?? 0) + 1;
    const target = this.#stateFilePath(orch.orchestrationId);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(orch, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, target);
    try {
      const stat = fs.statSync(target);
      this.fileMeta.set(orch.orchestrationId, {
        mtimeMs: stat.mtimeMs,
        stateVersion: orch.stateVersion,
      });
    } catch {
      // 忽略 stat 异常
    }
  }

  #readEventsFromNdjson(orchestrationId) {
    const file = this.#eventsFilePath(orchestrationId);
    if (!fs.existsSync(file)) return [];
    try {
      const raw = fs.readFileSync(file, "utf8");
      const out = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          out.push(JSON.parse(trimmed));
        } catch {
          // 跳过截断行
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  #recordEvent(orch, eventData) {
    const entryAt = new Date().toISOString();
    const entry = {
      seq: orch.nextEventSeq,
      at: entryAt,
      orchestrationId: orch.orchestrationId,
      label: orch.label,
      correlationId: orch.correlationId,
      ...(orch.session?.sessionId ? { sessionId: orch.session.sessionId } : {}),
      ...(orch.session?.conversationId ? { conversationId: orch.session.conversationId } : {}),
      ...eventData,
    };
    orch.nextEventSeq += 1;
    orch.lastEventAt = entryAt;
    if (!orch.updatedAt || entryAt >= orch.updatedAt) {
      orch.updatedAt = entryAt;
    }
    orch.events.push(entry);
    if (orch.events.length > MAX_IN_MEMORY_EVENTS) {
      orch.events.splice(0, orch.events.length - MAX_IN_MEMORY_EVENTS);
    }
    try {
      this.#ensureStateDir();
      fs.appendFileSync(this.#eventsFilePath(orch.orchestrationId), `${JSON.stringify(entry)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // 忽略事件日志追加失败，不中断主状态机
    }
  }

  #loadFromDisk(orchestrationId) {
    const file = this.#stateFilePath(orchestrationId);
    if (!fs.existsSync(file)) return null;
    try {
      const stat = fs.statSync(file);
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || parsed.orchestrationId !== orchestrationId) {
        return null;
      }
      this.#reconcileLoadedState(parsed);
      this.orchestrations.set(orchestrationId, parsed);
      this.fileMeta.set(orchestrationId, {
        mtimeMs: stat.mtimeMs,
        stateVersion: parsed.stateVersion ?? 0,
      });
      return parsed;
    } catch {
      return null;
    }
  }

  #syncActiveFromDisk() {
    let entries;
    try {
      entries = fs.readdirSync(this.stateDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/^orch_[a-f0-9]+\.json$/i.test(entry.name)) continue;
      const id = entry.name.slice(0, -5);
      if (this.activeAdvances.has(id)) continue;
      if (!this.orchestrations.has(id)) {
        this.#loadFromDisk(id);
      } else {
        const mem = this.orchestrations.get(id);
        try {
          const stat = fs.statSync(this.#stateFilePath(id));
          const prevMeta = this.fileMeta.get(id);
          if (!prevMeta || stat.mtimeMs > prevMeta.mtimeMs) {
            const diskParsed = JSON.parse(fs.readFileSync(this.#stateFilePath(id), "utf8"));
            if (
              diskParsed &&
              diskParsed.orchestrationId === id &&
              (diskParsed.stateVersion ?? 0) > (mem.stateVersion ?? 0)
            ) {
              this.#reconcileLoadedState(diskParsed);
              this.orchestrations.set(id, diskParsed);
              this.fileMeta.set(id, {
                mtimeMs: stat.mtimeMs,
                stateVersion: diskParsed.stateVersion ?? 0,
              });
            }
          }
        } catch {
          // 忽略同步读取异常
        }
      }
    }
  }

  /**
   * 进程重启/崩溃恢复检查：
   * - 未落定的 in_flight 任务强制标记 needs_reconciliation；
   * - advancing / running 在无存活会话时安全落回 paused(process_restarted_while_advancing) 以便 resume。
   */
  #reconcileLoadedState(orch) {
    let changed = false;
    if (orch.session?.active) {
      const alive =
        Boolean(orch.session.sessionId) &&
        this.sessionManager.snapshot().sessions.some((s) => s.sessionId === orch.session.sessionId);
      if (!alive) {
        orch.session.active = false;
        orch.session.sessionId = null;
        changed = true;
      }
    }

    if (orch.state === "awaiting_executor" && orch.currentTask?.status === "in_flight") {
      orch.state = "needs_reconciliation";
      orch.pauseReason = "process_restarted_with_inflight_task";
      orch.pauseReasons = ["process_restarted_with_inflight_task"];
      this.#markPausedClock(orch);
      orch.currentTask.status = "reconciling";
      this.#recordEvent(orch, {
        type: "reconciliation_required",
        taskId: orch.currentTask.taskId,
        revision: orch.currentTask.revision,
        reason: "Process restarted while task was in_flight; verify workspace before continuing.",
      });
      changed = true;
    } else if (
      (orch.state === "running" || orch.state === "advancing") &&
      !orch.session?.active &&
      !this.activeAdvances.has(orch.orchestrationId)
    ) {
      orch.state = "paused";
      orch.pauseReason = "process_restarted_while_advancing";
      orch.pauseReasons = ["process_restarted_while_advancing"];
      orch.advancingMeta = null;
      this.#markPausedClock(orch);
      this.#recordEvent(orch, {
        type: "orchestration_paused",
        reason: "process_restarted_while_advancing",
        reasons: ["process_restarted_while_advancing"],
      });
      changed = true;
    }

    if (changed) {
      this.#persist(orch);
    }
  }

  #formatStateResponse(orch) {
    const pauseReasons = Array.isArray(orch.pauseReasons)
      ? [...orch.pauseReasons]
      : orch.pauseReason
        ? [orch.pauseReason]
        : [];
    const nextAction = (() => {
      switch (orch.state) {
        case "advancing":
          return "Orchestrator is still running in the background. Poll orch_status(orchestrationId, waitMs=30000) or cancel/takeover.";
        case "awaiting_executor":
          return "Execute currentDirective locally within scope/permissions, verify evidence, then call orch_report.";
        case "awaiting_approval":
          return "Pending user/policy approval. Call orch_control(action='approve') or orch_control(action='reject_approval').";
        case "awaiting_independent_review":
          return "Mutations occurred. Run an independent `review` conversation (different conversationId) and submit via orch_report(independentReview=...).";
        case "needs_reconciliation":
          return "Interrupted mid-flight. Inspect workspace and call orch_control(action='reconcile', reconciliationOutcome='completed'|'not_executed'|'partial').";
        case "paused":
          return "Paused. Inspect pauseReason/pauseReasons/lastErrorSummary and call orch_control(action='resume'|'cancel'|'takeover').";
        case "running":
          return "Orchestrator session active; submit the reconciled stage result via orch_report or cancel/takeover.";
        default:
          return `Orchestration is in state '${orch.state}'.`;
      }
    })();

    return {
      orchestrationId: orch.orchestrationId,
      protocolVersion: orch.protocolVersion,
      stateVersion: orch.stateVersion ?? 1,
      label: orch.label,
      correlationId: orch.correlationId,
      state: orch.state,
      pauseReason: orch.pauseReason,
      pauseReasons,
      advancingMeta: orch.advancingMeta ?? null,
      nextAction,
      requestedModel: orch.session.requestedModel,
      resolvedModel: orch.session.resolvedModel,
      resolvedModelLabel: orch.session.resolvedModelLabel,
      resolvedEffort: orch.session.resolvedEffort,
      conversationId: orch.session.conversationId,
      sessionId: orch.session.sessionId,
      sessionActive: orch.session.active,
      currentDirective: orch.currentTask?.directive ?? null,
      currentTaskStatus: orch.currentTask?.status ?? null,
      pendingApproval: orch.pendingApproval,
      independentReview: orch.independentReview,
      budget: {
        maxPhases: orch.budget.maxPhases,
        phasesUsed: orch.budget.phasesUsed,
        remainingPhases: Math.max(0, orch.budget.maxPhases - orch.budget.phasesUsed),
        maxTaskRetries: orch.budget.maxTaskRetries,
        taskRetries: { ...(orch.budget.taskRetries ?? {}) },
        taskAttempts: { ...(orch.budget.taskAttempts ?? {}) },
        taskNonDoneAttempts: { ...(orch.budget.taskNonDoneAttempts ?? {}) },
        maxNoProgressRounds: orch.budget.maxNoProgressRounds,
        noProgressStreak: orch.budget.noProgressStreak,
        repeatedDirectiveStreak: orch.budget.repeatedDirectiveStreak ?? 0,
        maxTotalTokens: orch.budget.maxTotalTokens,
        totalTokensUsed: orch.budget.totalTokensUsed,
        maxDurationMs: orch.budget.maxDurationMs,
        activeElapsedMs: this.#getActiveElapsedMs(orch),
        maxExecutorSteps: orch.budget.maxExecutorSteps ?? null,
        executorStepsUsed: orch.budget.executorStepsUsed ?? 0,
      },
      recordedMutations: [...orch.recordedMutations],
      artifacts: [...orch.artifacts],
      lastErrorSummary: orch.lastErrorSummary,
      latestEventSeq: orch.nextEventSeq - 1,
      lastEventAt: orch.lastEventAt ?? orch.events.at(-1)?.at ?? orch.updatedAt,
      stateFile: this.#stateFilePath(orch.orchestrationId),
      createdAt: orch.createdAt,
      updatedAt: orch.updatedAt,
      finishedAt: orch.finishedAt,
    };
  }
}
