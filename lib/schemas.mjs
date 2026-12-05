/**
 * `plan` 工具强制使用的结构化施工方案 JSON Schema。
 */
export const PLAN_JSON_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["summary", "assumptions", "risks", "filesToTouch", "steps", "verificationPlan", "openQuestions"],
  properties: {
    summary: {
      type: "string",
      description: "High-level summary of the implementation plan and architectural approach.",
    },
    assumptions: {
      type: "array",
      items: { type: "string" },
      description: "Explicit assumptions made during read-only inspection.",
    },
    risks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "description", "mitigation"],
        properties: {
          severity: { type: "string", enum: ["high", "medium", "low"] },
          description: { type: "string" },
          mitigation: { type: "string" },
        },
      },
      description: "Key technical, security, or regression risks with concrete mitigations.",
    },
    filesToTouch: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "action", "reason"],
        properties: {
          path: { type: "string" },
          action: { type: "string", enum: ["create", "modify", "delete", "inspect"] },
          reason: { type: "string" },
        },
      },
      description: "Files expected to be created, modified, deleted, or inspected.",
    },
    steps: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "description", "files", "verification"],
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          files: { type: "array", items: { type: "string" } },
          verification: { type: "string" },
        },
      },
      description: "Ordered, actionable implementation steps.",
    },
    verificationPlan: {
      type: "array",
      items: { type: "string" },
      description: "Commands, tests, and checks to confirm correctness after implementation.",
    },
    openQuestions: {
      type: "array",
      items: { type: "string" },
      description: "Unresolved ambiguities or product decisions requiring confirmation.",
    },
  },
});

/**
 * `review` 工具强制使用的 P0/P1/P2 结构化代码审查 JSON Schema。
 */
export const REVIEW_JSON_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["summary", "overallVerdict", "counts", "findings", "positiveNotes", "testingGaps"],
  properties: {
    summary: {
      type: "string",
      description: "Concise executive summary of the code review.",
    },
    overallVerdict: {
      type: "string",
      enum: ["approve", "comment", "request_changes"],
      description: "Overall review verdict based on finding severities.",
    },
    counts: {
      type: "object",
      additionalProperties: false,
      required: ["p0", "p1", "p2"],
      properties: {
        p0: { type: "integer", minimum: 0 },
        p1: { type: "integer", minimum: 0 },
        p2: { type: "integer", minimum: 0 },
      },
      description: "Count of findings grouped by priority.",
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "category", "title", "file", "line", "description", "impact", "suggestion"],
        properties: {
          severity: {
            type: "string",
            enum: ["P0", "P1", "P2"],
            description: "P0=blocker/security/data-loss, P1=major bug/correctness/perf, P2=minor/maintainability.",
          },
          category: {
            type: "string",
            enum: ["correctness", "security", "performance", "concurrency", "architecture", "maintainability", "testing"],
          },
          title: { type: "string" },
          file: { type: "string" },
          line: { type: "integer", minimum: 0 },
          description: { type: "string" },
          impact: { type: "string" },
          suggestion: { type: "string" },
        },
      },
      description: "Prioritized list of actionable code review findings.",
    },
    positiveNotes: {
      type: "array",
      items: { type: "string" },
      description: "Notable strengths or well-implemented parts of the code.",
    },
    testingGaps: {
      type: "array",
      items: { type: "string" },
      description: "Missing edge-case tests or verification gaps.",
    },
  },
});

/**
 * 构建 `plan` 工具的只读提示词。
 */
export function buildPlanPrompt({ task, context, constraints, files }) {
  const parts = [
    "You are operating in strict READ-ONLY planning mode (--mode plan --sandbox).",
    "Do NOT modify any files or perform destructive actions. Inspect the codebase as needed and return a concrete, executable implementation plan matching the enforced JSON schema.",
    "",
    `## Task\n${task}`,
  ];

  if (context) {
    parts.push("", `## Context\n${context}`);
  }
  if (Array.isArray(files) && files.length > 0) {
    parts.push("", `## Focus Files / Paths\n${files.map((f) => `- ${f}`).join("\n")}`);
  }
  if (constraints) {
    parts.push("", `## Constraints\n${constraints}`);
  }
  return parts.join("\n");
}

/**
 * 构建 `review` 工具的只读提示词。
 */
export function buildReviewPrompt({ target, diff, files, focus, context }) {
  const parts = [
    "You are operating in strict READ-ONLY code review mode (--mode plan --sandbox).",
    "Do NOT modify any files. Audit the code thoroughly and classify every actionable issue strictly as:",
    "- P0: Critical blocker, security vulnerability, data loss, crash, or broken core contract.",
    "- P1: Significant correctness bug, race condition, severe performance regression, or broken edge case.",
    "- P2: Minor improvement, clarity, maintainability, or non-blocking polish.",
    "Return ONLY structured output matching the enforced JSON schema, ensuring counts.p0/p1/p2 accurately match the findings array.",
  ];

  if (target) {
    parts.push("", `## Review Target\n${target}`);
  }
  if (Array.isArray(files) && files.length > 0) {
    parts.push("", `## Files to Inspect\n${files.map((f) => `- ${f}`).join("\n")}`);
  }
  if (focus) {
    parts.push("", `## Review Focus\n${focus}`);
  }
  if (context) {
    parts.push("", `## Additional Context\n${context}`);
  }
  if (diff) {
    parts.push("", `## Diff / Patch\n\`\`\`diff\n${diff}\n\`\`\``);
  }

  return parts.join("\n");
}
