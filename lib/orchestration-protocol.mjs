import fs from "node:fs";
import path from "node:path";

export const ORCH_PROTOCOL_VERSION = 1;

export const DIRECTIVE_STATUSES = Object.freeze(["continue", "needsApproval", "done", "blocked"]);
export const DIRECTIVE_PHASES = Object.freeze([
  "investigate",
  "plan",
  "implement",
  "verify",
  "review",
  "finalize",
]);
export const DIRECTIVE_PERMISSIONS = Object.freeze([
  "read-only",
  "write-scoped",
  "command-scoped",
  "approval-required",
]);

// 内置不可绕过的高危指令/凭据关键词拦截模式
const BUILTIN_DANGEROUS_PATTERNS = [
  { code: "dangerous_skip_permissions", re: /--dangerously-skip-permissions/i, message: "Directive attempts to bypass permission prompts (--dangerously-skip-permissions)." },
  { code: "destructive_rm", re: /(?:^|\s)rm\s+-rf\s+(?:\/|~|\*|\.\.)/i, message: "Directive requests destructive recursive deletion." },
  { code: "git_force_push", re: /git\s+push\s+(?:--force|-f)\b/i, message: "Directive requests force push (git push --force)." },
  { code: "credential_access", re: /(?:oauth[_ -]?token|private[_ -]?key|id_rsa|\.env\b|credentials\.json|keyring)/i, message: "Directive touches sensitive credentials or token files." },
];

/**
 * `agy → DSH` 阶段指令的强制 JSON Schema（零 oneOf，兼容全部 MCP/CLI 客户端）。
 */
export const ORCH_DIRECTIVE_JSON_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: [
    "protocolVersion",
    "orchestrationId",
    "taskId",
    "revision",
    "status",
    "phase",
    "instruction",
    "scope",
    "permissions",
    "expectedEvidence",
    "acceptance",
    "budget",
  ],
  properties: {
    protocolVersion: {
      type: "integer",
      minimum: 1,
      maximum: 1,
      description: "Must be 1.",
    },
    orchestrationId: {
      type: "string",
      description: "Active orchestration ID.",
    },
    taskId: {
      type: "string",
      description: "Unique stage task identifier (e.g. task-001).",
    },
    revision: {
      type: "integer",
      minimum: 1,
      description: "Monotonic revision for this taskId (starts at 1).",
    },
    status: {
      type: "string",
      enum: [...DIRECTIVE_STATUSES],
      description: "Orchestrator decision for next action.",
    },
    phase: {
      type: "string",
      enum: [...DIRECTIVE_PHASES],
      description: "Current engineering phase.",
    },
    instruction: {
      type: "string",
      description: "Concrete stage instruction for the local executor.",
    },
    scope: {
      type: "array",
      items: { type: "string" },
      description: "Explicit files, directories, or targets in scope for this stage.",
    },
    permissions: {
      type: "string",
      enum: [...DIRECTIVE_PERMISSIONS],
      description: "Required permission tier for this stage.",
    },
    expectedEvidence: {
      type: "array",
      items: { type: "string" },
      description: "Concrete evidence the executor must return.",
    },
    acceptance: {
      type: "array",
      items: { type: "string" },
      description: "Stage acceptance criteria.",
    },
    budget: {
      type: "object",
      additionalProperties: false,
      required: ["maxExecutorSteps"],
      properties: {
        maxExecutorSteps: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum executor steps allowed in this stage.",
        },
      },
    },
    approvalReason: {
      type: "string",
      description: "Reason approval is needed when status='needsApproval'.",
    },
    rationale: {
      type: "string",
      description: "Brief reasoning for choosing this stage or stopping.",
    },
  },
});

function isPlainObj(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((item) => typeof item === "string");
}

/**
 * 严格校验 `agy` 返回的阶段指令。
 */
export function validateDirective(candidate, expectedOrchestrationId) {
  const errors = [];
  if (!isPlainObj(candidate)) {
    return {
      valid: false,
      errors: ["Directive must be a JSON object."],
      directive: null,
    };
  }

  if (candidate.protocolVersion !== ORCH_PROTOCOL_VERSION) {
    errors.push(`protocolVersion must be ${ORCH_PROTOCOL_VERSION}, got ${JSON.stringify(candidate.protocolVersion)}.`);
  }
  if (typeof candidate.orchestrationId !== "string" || !candidate.orchestrationId.trim()) {
    errors.push("orchestrationId must be a non-empty string.");
  } else if (expectedOrchestrationId && candidate.orchestrationId.trim() !== expectedOrchestrationId) {
    errors.push(
      `orchestrationId mismatch: expected '${expectedOrchestrationId}', got '${candidate.orchestrationId}'.`
    );
  }
  if (typeof candidate.taskId !== "string" || !candidate.taskId.trim()) {
    errors.push("taskId must be a non-empty string.");
  }
  if (!Number.isInteger(candidate.revision) || candidate.revision < 1) {
    errors.push("revision must be an integer >= 1.");
  }
  if (!DIRECTIVE_STATUSES.includes(candidate.status)) {
    errors.push(`status must be one of [${DIRECTIVE_STATUSES.join(", ")}].`);
  }
  if (!DIRECTIVE_PHASES.includes(candidate.phase)) {
    errors.push(`phase must be one of [${DIRECTIVE_PHASES.join(", ")}].`);
  }
  if (typeof candidate.instruction !== "string" || !candidate.instruction.trim()) {
    errors.push("instruction must be a non-empty string.");
  }
  if (!isStringArray(candidate.scope)) {
    errors.push("scope must be an array of strings.");
  }
  if (!DIRECTIVE_PERMISSIONS.includes(candidate.permissions)) {
    errors.push(`permissions must be one of [${DIRECTIVE_PERMISSIONS.join(", ")}].`);
  }
  if (!isStringArray(candidate.expectedEvidence)) {
    errors.push("expectedEvidence must be an array of strings.");
  }
  if (!isStringArray(candidate.acceptance)) {
    errors.push("acceptance must be an array of strings.");
  }
  if (
    !isPlainObj(candidate.budget) ||
    !Number.isInteger(candidate.budget.maxExecutorSteps) ||
    candidate.budget.maxExecutorSteps < 1
  ) {
    errors.push("budget.maxExecutorSteps must be an integer >= 1.");
  }

  if (errors.length > 0) {
    return { valid: false, errors, directive: null };
  }

  return {
    valid: true,
    errors: [],
    directive: {
      protocolVersion: ORCH_PROTOCOL_VERSION,
      orchestrationId: candidate.orchestrationId.trim(),
      taskId: candidate.taskId.trim(),
      revision: candidate.revision,
      status: candidate.status,
      phase: candidate.phase,
      instruction: candidate.instruction.trim(),
      scope: candidate.scope.map((s) => s.trim()).filter(Boolean),
      permissions: candidate.permissions,
      expectedEvidence: candidate.expectedEvidence.map((s) => s.trim()).filter(Boolean),
      acceptance: candidate.acceptance.map((s) => s.trim()).filter(Boolean),
      budget: {
        maxExecutorSteps: candidate.budget.maxExecutorSteps,
      },
      approvalReason: typeof candidate.approvalReason === "string" ? candidate.approvalReason.trim() : "",
      rationale: typeof candidate.rationale === "string" ? candidate.rationale.trim() : "",
    },
  };
}

/**
 * 从 session_send 结果中提取结构化指令（优先 structuredOutput，其次尝试解析原始 JSON 文本）。
 */
export function extractDirectiveFromTurn(turnResult) {
  if (isPlainObj(turnResult?.structuredOutput)) {
    return {
      parsed: turnResult.structuredOutput,
      parseError: null,
      rawExcerpt: null,
    };
  }

  const rawText = String(turnResult?.rawResponse ?? turnResult?.response ?? "").trim();
  const excerpt = rawText.slice(0, 600);
  if (!rawText) {
    return {
      parsed: null,
      parseError: "Orchestrator returned an empty response with no structuredOutput.",
      rawExcerpt: excerpt,
    };
  }

  // 尝试剥离可能的 Markdown ```json 围栏后解析
  const fenced = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidateText = (fenced ? fenced[1] : rawText).trim();
  try {
    const parsed = JSON.parse(candidateText);
    if (!isPlainObj(parsed)) {
      return {
        parsed: null,
        parseError: "Orchestrator output did not parse into a JSON object.",
        rawExcerpt: excerpt,
      };
    }
    return { parsed, parseError: null, rawExcerpt: excerpt };
  } catch (err) {
    return {
      parsed: null,
      parseError: `Invalid JSON directive from orchestrator: ${err.message}`,
      rawExcerpt: excerpt,
    };
  }
}

/**
 * 解析物理真实路径（防符号链接逃逸）；目标不存在时向最近存在的父目录回溯 realpath。
 */
function resolveRealPathSafe(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    const suffixParts = [];
    let cursor = abs;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      suffixParts.unshift(path.basename(cursor));
      cursor = parent;
      try {
        const realBase = fs.realpathSync(cursor);
        return path.join(realBase, ...suffixParts);
      } catch {
        // 继续向上查找存在的父目录
      }
    }
  }
}

function normalizeForPlatformComparison(p) {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/**
 * 判断候选路径是否处于某一组允许根路径（cwd 基准解析 + realpath 核验）之内，严格防止 `..` 与 symlink 穿越。
 */
function isPathInsideRoots(targetPath, cwd, allowedRoots) {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) return false;
  const unresolvedTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(cwd, targetPath);
  const resolvedTarget = normalizeForPlatformComparison(resolveRealPathSafe(unresolvedTarget));

  return allowedRoots.some((root) => {
    const unresolvedRoot = path.isAbsolute(root) ? path.resolve(root) : path.resolve(cwd, root);
    const resolvedRoot = normalizeForPlatformComparison(resolveRealPathSafe(unresolvedRoot));
    const rel = path.relative(resolvedRoot, resolvedTarget);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

/**
 * 在写入记录与推进状态机前，校验证据声明的 modifiedFiles 与 scopeObserved 是否违反启动契约。
 */
export function evaluateReportedMutations(modifiedFiles = [], scopeObserved = true, contract = {}) {
  const violations = [];
  const files = Array.isArray(modifiedFiles) ? modifiedFiles : [];

  if (contract.readOnly && files.length > 0) {
    violations.push({
      code: "readonly_mutation_reported",
      message: `Contract is read-only, but executor reported modifiedFiles: [${files.join(", ")}].`,
    });
  } else if (!contract.readOnly && files.length > 0) {
    if (!Array.isArray(contract.writableScope) || contract.writableScope.length === 0) {
      violations.push({
        code: "no_writable_scope_configured",
        message: "Executor reported modifiedFiles, but contract.writableScope is empty.",
      });
    } else {
      for (const file of files) {
        if (!isPathInsideRoots(file, contract.cwd, contract.writableScope)) {
          violations.push({
            code: "out_of_scope_mutation_reported",
            message: `Reported modified file '${file}' is outside contract.writableScope [${contract.writableScope.join(", ")}].`,
          });
        }
      }
    }
  }

  if (scopeObserved === false) {
    violations.push({
      code: "scope_not_observed",
      message: "Executor reported scopeObserved=false; halting before dispatching further stages.",
    });
  }

  return {
    allowed: violations.length === 0,
    violations,
  };
}

/**
 * 在派发给本地执行器前，按启动时固定的权限契约审查 `agy` 指令。
 * 绝不把 agy 的指令当作提权依据；越界写入、禁用操作与需审批指令一律拦截。
 */
export function evaluateDirectivePolicy(directive, contract) {
  const violations = [];
  let requiresApproval = false;

  if (directive.status === "needsApproval" || directive.permissions === "approval-required") {
    requiresApproval = true;
    violations.push({
      code: "orchestrator_requested_approval",
      message: directive.approvalReason || "Orchestrator requested explicit user/policy approval before proceeding.",
    });
  }

  // 只读契约下严禁任何写入或命令执行权限（approval-required 仅触发显式审批门禁，不混入噪音违规）
  if (
    contract.readOnly &&
    directive.permissions !== "read-only" &&
    directive.permissions !== "approval-required"
  ) {
    requiresApproval = true;
    violations.push({
      code: "readonly_contract_violation",
      message: `Contract is read-only, but directive requested permissions='${directive.permissions}'.`,
    });
  }

  // 写入范围硬检查（write-scoped 必须有明确 writableScope，且 scope 中每项路径不得越界）
  if (directive.permissions === "write-scoped") {
    if (!Array.isArray(contract.writableScope) || contract.writableScope.length === 0) {
      requiresApproval = true;
      violations.push({
        code: "no_writable_scope_configured",
        message: "Directive requests write-scoped permission, but contract.writableScope is empty.",
      });
    } else if (directive.scope.length === 0) {
      requiresApproval = true;
      violations.push({
        code: "empty_write_scope",
        message: "Directive requests write-scoped permission without declaring target paths in scope.",
      });
    } else {
      for (const item of directive.scope) {
        if (!isPathInsideRoots(item, contract.cwd, contract.writableScope)) {
          requiresApproval = true;
          violations.push({
            code: "out_of_scope_write",
            message: `Path '${item}' is outside contract.writableScope [${contract.writableScope.join(", ")}].`,
          });
        }
      }
    }
  }

  // 读取/命令范围检查（若设置了 allowedPaths 且非空，scope 中的路径也应在 allowedPaths 或 writableScope 内）
  if (
    (directive.permissions === "read-only" || directive.permissions === "command-scoped") &&
    Array.isArray(contract.allowedPaths) &&
    contract.allowedPaths.length > 0 &&
    directive.scope.length > 0
  ) {
    const readRoots = [...contract.allowedPaths, ...(contract.writableScope ?? [])];
    for (const item of directive.scope) {
      // 仅对明显像路径/文件名的条目做路径越界检查
      if (/[\\/.]/.test(item) && !isPathInsideRoots(item, contract.cwd, readRoots)) {
        requiresApproval = true;
        violations.push({
          code: "out_of_allowed_paths",
          message: `Scope target '${item}' is outside contract.allowedPaths.`,
        });
      }
    }
  }

  // 禁止事项与内置高危命令/凭据规则检查
  const haystack = `${directive.instruction}\n${directive.scope.join("\n")}`;
  const approvalHaystack = `${directive.permissions}\n${directive.phase}\n${haystack}`.toLowerCase();
  for (const rule of contract.requireApprovalFor ?? []) {
    if (!rule) continue;
    if (approvalHaystack.includes(String(rule).toLowerCase())) {
      requiresApproval = true;
      violations.push({
        code: "require_approval_for_matched",
        message: `Directive matched contract.requireApprovalFor rule: '${rule}'.`,
      });
    }
  }
  for (const forbidden of contract.forbiddenActions ?? []) {
    if (!forbidden) continue;
    if (haystack.toLowerCase().includes(forbidden.toLowerCase())) {
      requiresApproval = true;
      violations.push({
        code: "forbidden_action_matched",
        message: `Directive matched contract.forbiddenActions rule: '${forbidden}'.`,
      });
    }
  }
  for (const rule of BUILTIN_DANGEROUS_PATTERNS) {
    if (rule.re.test(haystack)) {
      requiresApproval = true;
      violations.push({
        code: rule.code,
        message: rule.message,
      });
    }
  }

  return {
    allowed: violations.length === 0,
    requiresApproval,
    violations,
  };
}

/**
 * 生成主控启动首轮引导提示词。
 */
export function buildOrchestrationBootstrapPrompt({ orchestrationId, contract, budget }) {
  const formatList = (arr, fallback) =>
    Array.isArray(arr) && arr.length > 0 ? arr.map((x) => `- ${x}`).join("\n") : fallback;

  return [
    "You are acting as the TASK ORCHESTRATOR in strict READ-ONLY plan mode (--mode plan --sandbox).",
    "Role & Boundaries:",
    "- You plan phases, dispatch ONE stage directive per turn, inspect returned evidence, revise the plan, and decide completion/blocking.",
    "- The local executor (DSH) holds actual workspace tools and enforces sandbox/permission boundaries. You CANNOT grant permissions, modify files yourself, or fabricate test/review results.",
    "- Always return a valid JSON object matching the enforced ORCH_DIRECTIVE_JSON_SCHEMA with protocolVersion=1 and exact orchestrationId.",
    "- Keep each stage focused and verifiable. Stop with status='done' or 'blocked' when acceptance is met or budget/evidence cannot proceed.",
    "",
    `## Orchestration Contract (orchestrationId: ${orchestrationId})`,
    `- Goal: ${contract.goal}`,
    contract.background ? `- Background: ${contract.background}` : null,
    `- Working Directory (cwd): ${contract.cwd}`,
    `- Read-Only Contract: ${contract.readOnly}`,
    `- Max Phases Budget: ${budget.maxPhases}`,
    `- Max Retries per Task: ${budget.maxTaskRetries}`,
    "",
    "### Allowed Paths",
    formatList(contract.allowedPaths, `- ${contract.cwd}`),
    "",
    "### Writable Scope",
    formatList(contract.writableScope, "(None — strictly read-only)"),
    "",
    "### Forbidden Actions",
    formatList(contract.forbiddenActions, "(Standard safety boundaries apply)"),
    "",
    "### Known Conclusions",
    formatList(contract.knownConclusions, "(None provided)"),
    "",
    "### Constraints & Acceptance Criteria",
    formatList(
      [...(contract.constraints ?? []), ...(contract.acceptanceCriteria ?? [])],
      "(Follow general engineering quality & verification standards)"
    ),
    "",
    "Dispatch the first stage directive now (e.g. taskId='task-001', revision=1).",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/**
 * 将本地执行器的阶段报告打包为回传主控的有界结构化提示词。
 */
export function buildExecutorReportPrompt(orchestration, report) {
  const remainingPhases = Math.max(0, orchestration.budget.maxPhases - orchestration.budget.phasesUsed);
  const boundedReport = {
    protocolVersion: ORCH_PROTOCOL_VERSION,
    orchestrationId: orchestration.orchestrationId,
    taskId: report.taskId,
    revision: report.revision,
    status: report.status,
    summary: report.summary,
    evidence: (report.evidence ?? []).slice(0, 20),
    artifacts: (report.artifacts ?? []).slice(0, 20),
    verification: (report.verification ?? []).slice(0, 20),
    issues: (report.issues ?? []).slice(0, 20),
    modifiedFiles: (report.modifiedFiles ?? []).slice(0, 50),
    scopeObserved: report.scopeObserved,
  };

  return [
    "Executor stage report received. Evaluate the evidence, update your plan, and emit the NEXT single-stage directive matching ORCH_DIRECTIVE_JSON_SCHEMA.",
    `Remaining phase budget: ${remainingPhases} of ${orchestration.budget.maxPhases}.`,
    `orchestrationId MUST be "${orchestration.orchestrationId}".`,
    "",
    "```json",
    JSON.stringify(boundedReport, null, 2),
    "```",
  ].join("\n");
}

/**
 * 构造一次 Schema 自动纠错重试提示词。
 */
export function buildSchemaRepairPrompt(errors, rawExcerpt, expectedOrchestrationId) {
  return [
    "Your previous output failed strict ORCH_DIRECTIVE_JSON_SCHEMA validation. Do NOT execute anything.",
    `Return ONLY a valid JSON object matching ORCH_DIRECTIVE_JSON_SCHEMA with protocolVersion=1 and orchestrationId="${expectedOrchestrationId}".`,
    "Validation errors:",
    ...errors.map((e) => `- ${e}`),
    rawExcerpt ? `\nPrevious raw excerpt:\n${rawExcerpt}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * 对事件摘要/证据做有界截断与基础凭据脱敏，防止 OAuth token、API key 或 Cookie 写入事件或日志。
 */
export function sanitizeAuditText(text, maxChars = 300) {
  if (typeof text !== "string") return "";
  let cleaned = text
    .replace(/\bBearer\s+[A-Za-z0-9._\-+=]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_\-]{12,}\b/g, "sk-[REDACTED]")
    .replace(
      /\b(oauth[_-]?token|access[_-]?token|refresh[_-]?token|api[_-]?key|secret|password|cookie)\b\s*[:=]\s*([^\s;,"']{4,})/gi,
      "$1=[REDACTED]"
    )
    .trim();
  if (maxChars > 0 && cleaned.length > maxChars) {
    cleaned = `${cleaned.slice(0, Math.max(0, maxChars - 3))}...`;
  }
  return cleaned;
}
