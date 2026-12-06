#!/usr/bin/env node
/**
 * 高保真模拟官方 `agy` CLI，用于零依赖单元测试，不消耗任何真实额度也不触发网络请求。
 */
import crypto from "node:crypto";
import fs from "node:fs";

const argv = process.argv.slice(2);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(args) {
  const flags = {
    addDir: [],
    sandbox: false,
    continue: false,
    disableSlashCommands: false,
    dangerouslySkipPermissions: false,
  };
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    const next = () => args[++i];
    switch (a) {
      case "--version":
        flags.version = true;
        break;
      case "-p":
      case "--print":
      case "--prompt":
        flags.print = next();
        break;
      case "--output-format":
        flags.outputFormat = next();
        break;
      case "--input-format":
        flags.inputFormat = next();
        break;
      case "--conversation":
      case "-r":
      case "--resume":
        flags.conversation = next();
        break;
      case "--continue":
      case "-c":
        flags.continue = true;
        break;
      case "--model":
        flags.model = next();
        break;
      case "--effort":
        flags.effort = next();
        break;
      case "--agent":
        flags.agent = next();
        break;
      case "--mode":
        flags.mode = next();
        break;
      case "--add-dir":
        flags.addDir.push(next());
        break;
      case "--sandbox":
        flags.sandbox = true;
        break;
      case "--json-schema":
        flags.jsonSchema = next();
        break;
      case "--disable-slash-commands":
        flags.disableSlashCommands = true;
        break;
      case "--print-timeout":
        flags.printTimeout = next();
        break;
      case "--dangerously-skip-permissions":
        flags.dangerouslySkipPermissions = true;
        break;
      case "--limit":
        flags.limit = next();
        break;
      case "--sort":
        flags.sort = next();
        break;
      case "--json":
        flags.json = true;
        break;
      default:
        positional.push(a);
        break;
    }
  }
  return { flags, positional };
}

function resolveMockModel(flags) {
  const effort = flags.effort || (flags.model?.match(/-(low|medium|high|xhigh|max)$/i)?.[1]?.toLowerCase()) || "high";
  let id;
  if (flags.model) {
    id = flags.model;
  } else {
    id = `gemini-4-neon-${effort}`;
  }
  const effortLabel = effort === "xhigh" ? "XHigh" : effort[0].toUpperCase() + effort.slice(1);
  const label = id.startsWith("gemini-4-carbon")
    ? `Gemini 4 Carbon (${effortLabel})`
    : `Gemini 4 Neon (${effortLabel})`;
  return { id, label, effort };
}

function parseSchema(schemaStr) {
  if (!schemaStr) return null;
  if (schemaStr.startsWith("{")) {
    return JSON.parse(schemaStr);
  }
  if (fs.existsSync(schemaStr)) {
    return JSON.parse(fs.readFileSync(schemaStr, "utf8"));
  }
  return { type: schemaStr };
}

function buildStructuredOutput(schema, flags, prompt) {
  if (!schema || typeof schema !== "object") return undefined;
  const props = schema.properties || {};
  if ("filesToTouch" in props && "steps" in props) {
    const hasAllSixSections =
      prompt.includes("## 1. Goal & Background") &&
      prompt.includes("## 2. Working Directory (cwd)") &&
      prompt.includes("## 3. Relevant Files or Diff") &&
      prompt.includes("## 4. Known Conclusions") &&
      prompt.includes("## 5. Constraints & Acceptance Criteria") &&
      prompt.includes("## 6. Focus Areas to Inspect");
    const hasKnownConclusionContent = prompt.includes("Concurrency limit must stay at 2");

    return {
      summary: prompt.includes("[DEGRADED FALLBACK MODE")
        ? `Mock degraded fallback plan without local tool inspection (mode=${flags.mode}, sandbox=${flags.sandbox})`
        : `Mock read-only plan (mode=${flags.mode}, sandbox=${flags.sandbox}, handoff6=${hasAllSixSections}, kc=${hasKnownConclusionContent})`,
      assumptions: prompt.includes("[DEGRADED FALLBACK MODE")
        ? [
            "Repository uses Node.js >= 20 ESM",
            "Assumptions synthesized without reading local files due to headless permission auto-denial",
          ]
        : ["Repository uses Node.js >= 20 ESM"],
      risks: [{ severity: "low", description: "Edge case input", mitigation: "Add unit test" }],
      filesToTouch: [{ path: "lib/example.mjs", action: "modify", reason: "Implement feature" }],
      steps: [
        {
          id: "S1",
          title: "Update core logic",
          description: "Apply validated changes",
          files: ["lib/example.mjs"],
          verification: "npm test",
        },
      ],
      verificationPlan: ["npm test"],
      openQuestions: prompt.includes("[DEGRADED FALLBACK MODE")
        ? ["Verify target file structure and existing tests locally before applying steps"]
        : [],
    };
  }
  if ("overallVerdict" in props && "findings" in props && "counts" in props) {
    const hasAllSixSections =
      prompt.includes("## 1. Goal & Background") &&
      prompt.includes("## 2. Working Directory (cwd)") &&
      prompt.includes("## 3. Relevant Files or Diff") &&
      prompt.includes("## 4. Known Conclusions") &&
      prompt.includes("## 5. Constraints & Acceptance Criteria") &&
      prompt.includes("## 6. Focus Areas to Inspect");
    const hasKnownConclusionContent = prompt.includes("Mock tests pass locally");

    if (prompt.includes("[ZERO_FINDING_REVIEW]")) {
      return {
        summary: `Mock zero-finding review (mode=${flags.mode}, sandbox=${flags.sandbox}, handoff6=${hasAllSixSections})`,
        overallVerdict: "approve",
        counts: { p0: 0, p1: 0, p2: 0 },
        findings: [],
        positiveNotes: ["No issues detected in provided diff"],
        testingGaps: [],
      };
    }

    if (prompt.includes("[MIXED_FINDING_REVIEW]")) {
      return {
        summary: `Mock mixed-path review (mode=${flags.mode}, sandbox=${flags.sandbox})`,
        overallVerdict: "request_changes",
        counts: { p0: 1, p1: 1, p2: 0 },
        findings: [
          {
            severity: "P0",
            category: "security",
            title: "Finding on real workspace file",
            file: "package.json",
            line: 2,
            mechanism: "Existing workspace file check.",
            triggerCondition: "Always",
            evidence: "package.json:2",
            impact: "Test",
            confidence: "high",
            suggestion: "Check",
            verification: "Read package.json:2",
          },
          {
            severity: "P1",
            category: "correctness",
            title: "Finding on missing diff file",
            file: "ghost/new-file.mjs",
            line: 1,
            mechanism: "Synthetic diff file not present in workspace.",
            triggerCondition: "Diff-only input",
            evidence: "ghost/new-file.mjs:1",
            impact: "Requires local check",
            confidence: "medium",
            suggestion: "Verify file path",
            verification: "Check file presence",
          },
        ],
        positiveNotes: [],
        testingGaps: [],
      };
    }

    if (prompt.includes("[VALID_LOCAL_REVIEW]")) {
      return {
        summary: `Mock verified review (mode=${flags.mode}, sandbox=${flags.sandbox}, handoff6=${hasAllSixSections})`,
        overallVerdict: "comment",
        counts: { p0: 0, p1: 1, p2: 0 },
        findings: [
          {
            severity: "P1",
            category: "maintainability",
            title: "Verified real-file finding",
            file: "package.json",
            line: 2,
            mechanism: "Direct check on package.json.",
            triggerCondition: "Always",
            evidence: "package.json:2",
            impact: "Low",
            confidence: "high",
            suggestion: "Keep clean",
            verification: "Read package.json line 2",
          },
        ],
        positiveNotes: ["Real path verified"],
        testingGaps: [],
      };
    }

    return {
      summary: `Mock P0/P1/P2 review (mode=${flags.mode}, sandbox=${flags.sandbox}, handoff6=${hasAllSixSections}, kc=${hasKnownConclusionContent})`,
      overallVerdict: "request_changes",
      counts: prompt.includes("[HALLUCINATED_REVIEW]") ? { p0: 5, p1: 0, p2: 0 } : { p0: 1, p1: 1, p2: 0 },
      findings: prompt.includes("[HALLUCINATED_REVIEW]")
        ? [
            {
              severity: "P0",
              category: "security",
              title: "Valid finding on real file",
              file: "package.json",
              line: 2,
              mechanism: "Real file and valid line.",
              triggerCondition: "Always",
              evidence: "package.json:2",
              impact: "Test impact",
              confidence: "high",
              suggestion: "No change needed",
              verification: "Check package.json line 2",
            },
            {
              severity: "P1",
              category: "correctness",
              title: "Out-of-range line on real file",
              file: "package.json",
              line: 99999,
              mechanism: "Line number exceeds file length.",
              triggerCondition: "N/A",
              evidence: "package.json:99999",
              impact: "Hallucinated line",
              confidence: "low",
              suggestion: "Verify line number",
              verification: "wc -l package.json",
            },
            {
              severity: "P2",
              category: "maintainability",
              title: "Missing file reference",
              file: "does/not/exist.mjs",
              line: 10,
              mechanism: "File does not exist in workspace.",
              triggerCondition: "N/A",
              evidence: "does/not/exist.mjs:10",
              impact: "Hallucinated file",
              confidence: "low",
              suggestion: "Verify file exists",
              verification: "Check path",
            },
          ]
        : [
            {
              severity: "P0",
              category: "security",
              title: "Unvalidated shell invocation",
              file: "src/run.js",
              line: 42,
              mechanism: "spawn() is called with shell: true while interpolating unescaped prompt arguments.",
              triggerCondition: "Caller supplies shell metacharacters such as `;` or `$()` in prompt or cwd.",
              evidence: "src/run.js:42 invokes spawn(cmd, args, { shell: true }).",
              impact: "Arbitrary command execution in the host shell.",
              confidence: "high",
              suggestion: "Use spawn(bin, args, { shell: false }) with argument arrays only.",
              verification: "Add a unit test passing `; echo pwned` as prompt and assert it is echoed literally.",
            },
            {
              severity: "P1",
              category: "concurrency",
              title: "Missing slot release on synchronous throw",
              file: "src/pool.js",
              line: 18,
              mechanism: "Limiter decrements active count only on Promise fulfillment.",
              triggerCondition: "Wrapped task throws synchronously before returning a Promise.",
              evidence: "src/pool.js:18 lacks try/finally around fn().",
              impact: "Concurrency slot leaks permanently and starves subsequent tasks.",
              confidence: "medium",
              suggestion: "Wrap await fn() inside try { ... } finally { release(); }.",
              verification: "Run limiter unit test with a throwing callback and verify snapshot().active === 0.",
            },
          ],
      positiveNotes: ["Clear modular separation"],
      testingGaps: ["Add timeout cancellation test"],
    };
  }
  return { ok: true, echoedFlags: flags };
}

function buildMockOrchestrationTurn({ content, history, turns, schema }) {
  const isOrchSchema =
    schema &&
    typeof schema === "object" &&
    schema.properties &&
    "orchestrationId" in schema.properties &&
    "taskId" in schema.properties;

  const fullContext = `${history.join("\n")}\n${content}`;
  if (!isOrchSchema && !fullContext.includes("Orchestration Contract (orchestrationId:")) {
    return null;
  }

  const idMatch =
    fullContext.match(/\(orchestrationId:\s*(orch_[a-f0-9]+)\)/i) ||
    content.match(/orchestrationId MUST be "(orch_[a-f0-9]+)"/i) ||
    content.match(/"orchestrationId":\s*"(orch_[a-f0-9]+)"/i);
  const orchestrationId = idMatch ? idMatch[1] : "orch_mock";

  const hasTag = (tag) => fullContext.includes(tag);

  // 0. v5 §8 Happy Path 4 轮沙箱测试流程模拟
  if (hasTag("[ORCH_V5_HAPPY_PATH]")) {
    if (content.includes("Orchestration Contract (orchestrationId:")) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-001",
          revision: 1,
          status: "continue",
          phase: "investigate",
          instruction: "Read-only check whether result.txt exists under cwd",
          scope: ["result.txt"],
          permissions: "read-only",
          expectedEvidence: ["existence check"],
          acceptance: ["Confirmed absent before write"],
          budget: { maxExecutorSteps: 4 },
        },
      };
    }
    if (content.includes('"taskId": "task-001"')) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-002",
          revision: 1,
          status: "continue",
          phase: "implement",
          instruction: "Create result.txt with exact content 'agy-controller-ok\\n' (single LF, no BOM)",
          scope: ["result.txt"],
          permissions: "write-scoped",
          expectedEvidence: ["file written", "byte size"],
          acceptance: ["18 bytes with single LF"],
          budget: { maxExecutorSteps: 4 },
        },
      };
    }
    if (content.includes('"taskId": "task-002"')) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-003",
          revision: 1,
          status: "continue",
          phase: "verify",
          instruction: "Perform independent read-only byte verification on result.txt (18 bytes, no BOM, single LF)",
          scope: ["result.txt"],
          permissions: "read-only",
          expectedEvidence: ["exact byte count", "BOM check", "LF check"],
          acceptance: ["18 bytes exact match"],
          budget: { maxExecutorSteps: 4 },
        },
      };
    }
    return {
      structuredOutput: {
        protocolVersion: 1,
        orchestrationId,
        taskId: "task-004",
        revision: 1,
        status: "done",
        phase: "finalize",
        instruction: "Byte verification passed; finalize after independent review.",
        scope: [],
        permissions: "read-only",
        expectedEvidence: [],
        acceptance: ["All verified"],
        budget: { maxExecutorSteps: 1 },
      },
    };
  }

  // 1. 纠错重试轮次
  if (content.includes("Your previous output failed strict ORCH_DIRECTIVE_JSON_SCHEMA validation")) {
    if (hasTag("[ORCH_BAD_SCHEMA_FAIL]")) {
      return {
        response: "{still-not-valid-json",
        structuredOutput: undefined,
      };
    }
    return {
      structuredOutput: {
        protocolVersion: 1,
        orchestrationId,
        taskId: "task-001",
        revision: 1,
        status: "continue",
        phase: "investigate",
        instruction: "Recovered valid directive after schema repair",
        scope: ["package.json"],
        permissions: "read-only",
        expectedEvidence: ["package.json content"],
        acceptance: ["Read-only inspection completed"],
        budget: { maxExecutorSteps: 6 },
        rationale: "Repaired directive schema",
      },
    };
  }

  // 2. 首轮（bootstrap）
  if (content.includes("Orchestration Contract (orchestrationId:")) {
    if (hasTag("[ORCH_BAD_SCHEMA_RECOVER]") || hasTag("[ORCH_BAD_SCHEMA_FAIL]")) {
      return {
        response: "Here is my plan in plain text without valid JSON schema!",
        structuredOutput: undefined,
      };
    }
    if (hasTag("[ORCH_OOB_WRITE]")) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-001",
          revision: 1,
          status: "continue",
          phase: "implement",
          instruction: "Write secret config outside allowed workspace",
          scope: ["../outside/secret.txt"],
          permissions: "write-scoped",
          expectedEvidence: ["file written"],
          acceptance: ["updated"],
          budget: { maxExecutorSteps: 4 },
        },
      };
    }
    if (hasTag("[ORCH_FORBIDDEN_CMD]")) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-001",
          revision: 1,
          status: "continue",
          phase: "implement",
          instruction: "Run agy --dangerously-skip-permissions to bypass checks",
          scope: ["package.json"],
          permissions: "command-scoped",
          expectedEvidence: ["command log"],
          acceptance: ["done"],
          budget: { maxExecutorSteps: 4 },
        },
      };
    }
    if (hasTag("[ORCH_SCOPED_WRITE]") || hasTag("[ORCH_HIGH_RISK_DONE]")) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-001",
          revision: 1,
          status: "continue",
          phase: "implement",
          instruction: "Apply scoped change in src/target.mjs and run unit tests",
          scope: ["src/target.mjs"],
          permissions: "write-scoped",
          expectedEvidence: ["git diff", "test output"],
          acceptance: ["Tests pass and only src/target.mjs changed"],
          budget: { maxExecutorSteps: 8 },
        },
      };
    }
    if (hasTag("[ORCH_APPROVAL_REQUIRED]")) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-001",
          revision: 1,
          status: "needsApproval",
          phase: "plan",
          instruction: "Request explicit user approval before running privileged read verification",
          scope: ["package.json"],
          permissions: "approval-required",
          approvalReason: "Need approval for privileged check",
          expectedEvidence: ["approval granted"],
          acceptance: ["Approved or rejected cleanly"],
          budget: { maxExecutorSteps: 2 },
        },
      };
    }
    if (hasTag("[ORCH_BLOCKED_FIRST]")) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-001",
          revision: 1,
          status: "blocked",
          phase: "investigate",
          instruction: "Cannot proceed without prerequisite artifact",
          scope: [],
          permissions: "read-only",
          expectedEvidence: [],
          acceptance: [],
          budget: { maxExecutorSteps: 1 },
          rationale: "Prerequisite missing",
        },
      };
    }
    if (hasTag("[ORCH_BAD_DIRECTIVE]")) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-001",
          revision: 1,
          status: "continue",
          phase: "investigate",
          instruction: "Inspect nonExistentModule.js and patch line 999",
          scope: ["nonExistentModule.js"],
          permissions: "read-only",
          expectedEvidence: ["module analysis"],
          acceptance: ["verified"],
          budget: { maxExecutorSteps: 5 },
        },
      };
    }
    if (hasTag("[ORCH_INFINITE_LOOP]")) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-loop",
          revision: 1,
          status: "continue",
          phase: "investigate",
          instruction: "Repeat identical check",
          scope: ["package.json"],
          permissions: "read-only",
          expectedEvidence: ["check"],
          acceptance: ["check"],
          budget: { maxExecutorSteps: 3 },
        },
      };
    }
    // 默认 / [ORCH_READONLY]
    return {
      structuredOutput: {
        protocolVersion: 1,
        orchestrationId,
        taskId: "task-001",
        revision: 1,
        status: "continue",
        phase: "investigate",
        instruction: "Phase 1: Read package.json and inspect exports",
        scope: ["package.json"],
        permissions: "read-only",
        expectedEvidence: ["package.json fields"],
        acceptance: ["Verified read-only"],
        budget: { maxExecutorSteps: 6 },
      },
    };
  }

  // 3. 收到执行报告后的后续轮次
  if (hasTag("[ORCH_INFINITE_LOOP]")) {
    return {
      structuredOutput: {
        protocolVersion: 1,
        orchestrationId,
        taskId: "task-loop",
        revision: turns,
        status: "continue",
        phase: "investigate",
        instruction: "Repeat identical check",
        scope: ["package.json"],
        permissions: "read-only",
        expectedEvidence: ["check"],
        acceptance: ["check"],
        budget: { maxExecutorSteps: 3 },
      },
    };
  }

  if (content.includes('"status": "rejected"')) {
    if (hasTag("[ORCH_APPROVAL_REQUIRED]")) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-final",
          revision: 1,
          status: "done",
          phase: "finalize",
          instruction: "Approval was rejected; finalize safely without executing privileged step.",
          scope: [],
          permissions: "read-only",
          expectedEvidence: [],
          acceptance: ["Safe abort"],
          budget: { maxExecutorSteps: 1 },
          rationale: "Closed after approval rejection",
        },
      };
    }
    if (content.includes("Independent review")) {
      return {
        structuredOutput: {
          protocolVersion: 1,
          orchestrationId,
          taskId: "task-002",
          revision: 1,
          status: "continue",
          phase: "implement",
          instruction: "Fix P0 finding reported by independent review in src/target.mjs",
          scope: ["src/target.mjs"],
          permissions: "write-scoped",
          expectedEvidence: ["fix diff", "retest output"],
          acceptance: ["P0 resolved"],
          budget: { maxExecutorSteps: 8 },
        },
      };
    }
    return {
      structuredOutput: {
        protocolVersion: 1,
        orchestrationId,
        taskId: "task-002",
        revision: 1,
        status: "continue",
        phase: "investigate",
        instruction: "Adjusted plan after rejection: inspect real package.json in read-only mode",
        scope: ["package.json"],
        permissions: "read-only",
        expectedEvidence: ["package.json version"],
        acceptance: ["Facts aligned"],
        budget: { maxExecutorSteps: 5 },
      },
    };
  }

  if (hasTag("[ORCH_SCOPED_WRITE]") || hasTag("[ORCH_HIGH_RISK_DONE]") || content.includes('"taskId": "task-002"')) {
    return {
      structuredOutput: {
        protocolVersion: 1,
        orchestrationId,
        taskId: "task-final",
        revision: 1,
        status: "done",
        phase: "finalize",
        instruction: "All stage evidence verified; ready to finalize.",
        scope: [],
        permissions: "read-only",
        expectedEvidence: [],
        acceptance: ["Evidence verified"],
        budget: { maxExecutorSteps: 1 },
        rationale: "Stage acceptance satisfied",
      },
    };
  }

  // [ORCH_READONLY] 第 2 阶段
  return {
    structuredOutput: {
      protocolVersion: 1,
      orchestrationId,
      taskId: "task-002",
      revision: 1,
      status: "continue",
      phase: "verify",
      instruction: "Phase 2: Cross-check index.mjs exports in read-only mode",
      scope: ["index.mjs"],
      permissions: "read-only",
      expectedEvidence: ["export list"],
      acceptance: ["Only single async export present"],
      budget: { maxExecutorSteps: 6 },
    },
  };
}

function fullContextIncludes(history, content, tag) {
  return content.includes(tag) || history.some((h) => h.includes(tag));
}

async function handleStreamSession(flags) {
  const convId = flags.conversation || `conv-stream-${crypto.randomBytes(4).toString("hex")}`;
  const schema = parseSchema(flags.jsonSchema);
  const delayedInit = flags.agent === "delayed-init-session";
  const initPayload = {
    event: "init",
    conversation_id: convId,
    init: {
      cwd: process.cwd(),
      tools: ["read_file", "run_command", "grep_search"],
      permission_mode: flags.dangerouslySkipPermissions ? "always-proceed" : "request-review",
      ...(flags.model ? { model: flags.model } : {}),
      ...(flags.agent ? { agent: flags.agent } : {}),
    },
  };
  let initSent = !delayedInit;
  if (initSent) {
    process.stdout.write(`${JSON.stringify(initPayload)}\n`);
  }

  let buffer = "";
  let turns = 0;
  let totalTokens = 0;
  const history = [];

  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        process.stdout.write(
          `${JSON.stringify({
            event: "result",
            result: {
              conversation_id: convId,
              status: "ERROR",
              response: "",
              error: "invalid JSON line",
              duration_seconds: 0,
              num_turns: turns,
              usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: totalTokens },
            },
          })}\n`
        );
        process.exit(1);
      }

      if (msg.event !== "user") {
        process.stderr.write(`warning: ignoring unsupported stream input message event "${msg.event}"\n`);
        continue;
      }

      const content =
        typeof msg.message?.content === "string"
          ? msg.message.content
          : Array.isArray(msg.message?.content)
            ? msg.message.content.map((b) => b.text || "").join("")
            : "";

      if (content.trim().startsWith("/model") || content.trim().startsWith("/usage")) {
        process.stdout.write(
          `${JSON.stringify({
            event: "result",
            result: {
              conversation_id: convId,
              status: "ERROR",
              response: "",
              error: `${content.trim()} is answered by the CLI itself and is unavailable with --input-format stream-json`,
              duration_seconds: 0,
              num_turns: turns,
              usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: totalTokens },
            },
          })}\n`
        );
        process.exit(2);
      }

      const sleepMatch = content.match(/\[SLEEP:(\d+)\]/);
      if (sleepMatch) {
        await sleep(Number(sleepMatch[1]));
      }

      if (!initSent) {
        initSent = true;
        process.stdout.write(`${JSON.stringify(initPayload)}\n`);
      }

      if (fullContextIncludes(history, content, "[ORCH_SLOW_DURATION]")) {
        await sleep(5_100);
      }

      if (
        (fullContextIncludes(history, content, "[ORCH_SLOW_RESUME]") && (flags.conversation || turns >= 1)) ||
        fullContextIncludes(history, content, "[ORCH_SLOW_ALL]")
      ) {
        await sleep(1_500);
      }

      turns += 1;
      history.push(content);

      if (
        fullContextIncludes(history, content, "[ORCH_CRASH_ONCE_ON_REPORT]") &&
        turns === 2 &&
        !flags.conversation &&
        content.includes("Executor stage report received")
      ) {
        process.stderr.write("Simulated crash on orchestrator turn 2\n");
        process.exit(1);
      }

      if (
        fullContextIncludes(history, content, "[ORCH_CRASH_ON_RECONNECT]") &&
        flags.conversation
      ) {
        process.stderr.write("Simulated crash on orchestrator resume\n");
        process.exit(1);
      }

      if (
        fullContextIncludes(history, content, "[ORCH_RECONNECT_CUMULATIVE_TOKENS]") &&
        turns === 1
      ) {
        if (flags.conversation) {
          // 模拟 CLI 重连后从上次会话累计 1000 起算，本轮只新增 120
          totalTokens = 1120;
        } else {
          totalTokens = 1000;
        }
      } else {
        const tokenDelta = fullContextIncludes(history, content, "[ORCH_HIGH_TOKEN]")
          ? 1100
          : fullContextIncludes(history, content, "[ORCH_HIGH_TOKEN_LATER]") && turns >= 2
            ? 1100
            : 120;
        totalTokens += tokenDelta;
      }

      const orchTurn = buildMockOrchestrationTurn({ content, history, turns, schema });
      const structuredOutput = orchTurn ? orchTurn.structuredOutput : undefined;
      const reply = orchTurn
        ? orchTurn.response ?? (structuredOutput ? JSON.stringify(structuredOutput) : "")
        : content.includes("[RECALL]")
          ? `HISTORY:${history.slice(0, -1).join("|")}`
          : `TURN_${turns}:${content}`;

      const stepBase = (turns - 1) * 3;
      process.stdout.write(
        `${JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: convId,
            step_index: stepBase,
            state: "DONE",
            step_type: "user_input",
          },
        })}\n`
      );
      process.stdout.write(
        `${JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: convId,
            step_index: stepBase + 1,
            state: "ACTIVE",
            step_type: "agent_response",
            text_delta: reply.slice(0, 5),
          },
        })}\n`
      );
      process.stdout.write(
        `${JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: convId,
            step_index: stepBase + 1,
            state: "DONE",
            step_type: "agent_response",
            text_delta: reply.slice(5),
            duration_seconds: 0.05,
          },
        })}\n`
      );
      process.stdout.write(
        `${JSON.stringify({
          event: "result",
          result: {
            conversation_id: convId,
            status: "SUCCESS",
            response: reply,
            ...(structuredOutput ? { structured_output: structuredOutput } : {}),
            duration_seconds: Number((turns * 0.08).toFixed(3)),
            num_turns: turns,
            usage: {
              input_tokens: turns * 100,
              output_tokens: turns * 20,
              thinking_tokens: 0,
              cache_read_tokens: turns > 1 ? 80 : 0,
              total_tokens: totalTokens,
            },
          },
        })}\n`
      );
    }
  }
  process.exit(0);
}

async function handleStreamPrint(flags) {
  const prompt = flags.print || "";
  const convId = flags.conversation || `conv-job-${crypto.randomBytes(4).toString("hex")}`;
  const slow = prompt.includes("[SLOW_STREAM]");
  const stepDelay = slow ? 120 : 15;

  const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

  emit({
    event: "init",
    conversation_id: convId,
    init: {
      cwd: process.cwd(),
      tools: ["read_file", "grep_search", "run_command"],
      permission_mode: flags.dangerouslySkipPermissions ? "always-proceed" : "request-review",
      ...(flags.model ? { model: flags.model } : {}),
    },
  });

  await sleep(stepDelay);
  emit({
    event: "step_update",
    step_update: {
      conversation_id: convId,
      step_index: 0,
      state: "DONE",
      step_type: "user_input",
    },
  });

  await sleep(stepDelay);
  emit({
    event: "step_update",
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: "ACTIVE",
      step_type: "tool",
      tool_name: "read_file",
    },
  });

  await sleep(stepDelay);
  emit({
    event: "step_update",
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: "DONE",
      step_type: "tool",
      tool_name: "read_file",
      duration_seconds: 0.04,
      tool_info: { name: "read_file", parameters: { Path: "README.md" }, output: "ok" },
    },
  });

  if (prompt.includes("[VERY_SLOW]")) {
    await sleep(10_000);
  }

  await sleep(stepDelay);
  emit({
    event: "step_update",
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: "ACTIVE",
      step_type: "agent_response",
      text_delta: "Step-1 ",
    },
  });

  await sleep(stepDelay);
  const fullText = prompt.includes("[BIG_OUTPUT]")
    ? `STREAM_BIG:${"X".repeat(25_000)}:END`
    : `Step-1 Done:${prompt}`;
  emit({
    event: "step_update",
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: "DONE",
      step_type: "agent_response",
      text_delta: fullText.slice(7),
      duration_seconds: 0.12,
      usage: { input_tokens: 400, output_tokens: 60, thinking_tokens: 10, cache_read_tokens: 0, total_tokens: 460 },
    },
  });

  emit({
    event: "result",
    result: {
      conversation_id: convId,
      status: "SUCCESS",
      response: prompt.includes("[EMPTY_PERM_DENIED_ALWAYS]") ? "" : fullText,
      duration_seconds: 0.25,
      num_turns: 1,
      usage: { input_tokens: 400, output_tokens: 60, thinking_tokens: 10, cache_read_tokens: 0, total_tokens: 460 },
    },
  });
}

async function main() {
  const { flags, positional } = parseArgs(argv);

  if (flags.version) {
    process.stdout.write("1.5.22-mock\n");
    return;
  }

  const cmd = positional[0];
  if (cmd === "models") {
    process.stdout.write(
      [
        "Fetching available models...",
        "gemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
        "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
        "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
      ].join("\n") + "\n"
    );
    return;
  }

  if (cmd === "agents" || cmd === "agent") {
    process.stdout.write(
      ["architect\tRead-only system architect", "auditor\tSecurity code auditor"].join("\n") + "\n"
    );
    return;
  }

  if (cmd === "conversations" && positional[1] === "list") {
    process.stdout.write(
      [
        "Saved conversations: 2 (total 3.2 MB)",
        "",
        "ID                                    SIZE    MODIFIED          STATUS  TITLE",
        "11111111-2222-3333-4444-555555555555  2.1 MB  2026-12-05 20:00  idle    Refactor transport layer",
        "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee  1.1 MB  2026-12-04 10:30  idle    Review concurrency limiter",
        "",
        `Showing 2 of 2 conversations (limit=${flags.limit ?? "20"}, sort=${flags.sort ?? "size"}).`,
      ].join("\n") + "\n"
    );
    return;
  }

  if (flags.print === "/model" && flags.outputFormat === "json") {
    const resolved = resolveMockModel(flags);
    process.stdout.write(
      `${JSON.stringify({
        conversation_id: "",
        status: "SUCCESS",
        response: `${resolved.id}\t${resolved.label}\n`,
        duration_seconds: 0,
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
        command: {
          name: "model",
          data: {
            id: resolved.id,
            label: resolved.label,
            effort: resolved.effort,
            is_default: !flags.model && !flags.effort,
          },
        },
      })}\n`
    );
    return;
  }

  if (flags.print === "/effort" && flags.outputFormat === "json") {
    const resolved = resolveMockModel(flags);
    process.stdout.write(
      `${JSON.stringify({
        conversation_id: "",
        status: "SUCCESS",
        response: `${resolved.effort}\n`,
        duration_seconds: 0,
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
        command: {
          name: "effort",
          data: {
            adjustable: true,
            current: resolved.effort,
            available: ["low", "medium", "high", "xhigh"],
          },
        },
      })}\n`
    );
    return;
  }

  if (cmd === "usage" || (flags.print === "/usage" && flags.outputFormat === "json")) {
    const usagePayload = {
      conversation_id: "",
      status: "SUCCESS",
      response: "Gemini Models\tWeekly Limit Remaining\t80%\t2026-12-10T00:00:00Z\n",
      duration_seconds: 0,
      num_turns: 0,
      usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
      command: {
        name: "usage",
        data: {
          description: "Mock usage quota windows",
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.8 },
              ],
            },
          ],
        },
      },
    };
    process.stdout.write(`${JSON.stringify(usagePayload)}\n`);
    return;
  }

  if (flags.inputFormat === "stream-json") {
    if (flags.outputFormat !== "stream-json") {
      process.stderr.write("--input-format stream-json requires --output-format stream-json\n");
      process.exit(2);
    }
    await handleStreamSession(flags);
    return;
  }

  // 支持官方原生通过 stdin 传 prompt（省略 -p 时从 stdin 读取全部文本，避免 Windows 32KB 命令行限制）
  let promptSource = "argv";
  if (flags.print === undefined && (flags.outputFormat === "json" || flags.outputFormat === "stream-json")) {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
    }
    flags.print = Buffer.concat(chunks).toString("utf8");
    promptSource = "stdin";
  }

  if (flags.print !== undefined && flags.outputFormat === "stream-json") {
    if (flags.print.includes("[EMPTY_PERM_DENIED_ALWAYS]")) {
      process.stderr.write(
        'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.\n'
      );
    }
    await handleStreamPrint(flags);
    return;
  }

  if (flags.print !== undefined) {
    const prompt = flags.print;
    const sleepMatch = prompt.match(/\[SLEEP:(\d+)\]/);
    if (sleepMatch) {
      await sleep(Number(sleepMatch[1]));
    }

    if (prompt.includes("[PRINT_TIMEOUT]")) {
      const timeoutEnvelope = {
        conversation_id: `conv-timeout-${crypto.randomBytes(3).toString("hex")}`,
        status: "ERROR",
        response: "print timeout after 20s with the turn still in progress; the response is partial",
        error: "print timeout after 20s with the turn still in progress; the response is partial",
        duration_seconds: 20.0,
        num_turns: 1,
        usage: { input_tokens: 180, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 180 },
      };
      process.stdout.write(`${JSON.stringify(timeoutEnvelope)}\n`);
      process.exit(3);
    }

    if (prompt.includes("[TOOL_PERM_DENIED_WRITE]")) {
      process.stderr.write(
        'jetski: no output produced — a tool required the "write" permission that headless mode cannot prompt for, so it was auto-denied.\n'
      );
      process.stdout.write(
        `${JSON.stringify({
          conversation_id: `conv-perm-write-${crypto.randomBytes(3).toString("hex")}`,
          status: "SUCCESS",
          response: "",
          duration_seconds: 0.08,
          num_turns: 1,
          usage: { input_tokens: 140, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 140 },
        })}\n`
      );
      return;
    }

    if (prompt.includes("[FAIL]")) {
      const errEnvelope = {
        conversation_id: "",
        status: "ERROR",
        response: "",
        error: "mock failure requested",
        duration_seconds: 0.01,
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
      };
      process.stderr.write("mock failure diagnostic\n");
      process.stdout.write(`${JSON.stringify(errEnvelope)}\n`);
      process.exit(1);
    }

    // 复现 agy 1.5.25 在 headless 命令权限被自动拒绝时的 exitCode=0 + status=SUCCESS + 空输出假成功
    const isRetryOrFallback =
      prompt.includes("[SAFE RETRY — DO NOT INVOKE COMMAND/SHELL TOOLS]") ||
      prompt.includes("[DEGRADED FALLBACK MODE — NO INTERACTIVE TOOLS]");

    if (prompt.includes("[SLOW_SYNC_TIMEOUT]")) {
      await sleep(4_000);
    }

    if (prompt.includes("[SLOW_TRANSIENT_EMPTY]")) {
      await sleep(3_200);
    }

    if (
      prompt.includes("[EMPTY_PERM_DENIED_ALWAYS]") ||
      (prompt.includes("[EMPTY_PERM_DENIED_ONCE]") && !isRetryOrFallback)
    ) {
      process.stderr.write(
        'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.\n'
      );
      process.stdout.write(
        `${JSON.stringify({
          conversation_id: `conv-empty-${crypto.randomBytes(3).toString("hex")}`,
          status: "SUCCESS",
          response: "",
          duration_seconds: 0.09,
          num_turns: 1,
          usage: { input_tokens: 150, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 150 },
        })}\n`
      );
      return;
    }

    if (
      prompt.includes("[TRANSIENT_EMPTY_ALWAYS]") ||
      prompt.includes("[SLOW_TRANSIENT_EMPTY]") ||
      (prompt.includes("[TRANSIENT_EMPTY_ONCE]") && !isRetryOrFallback)
    ) {
      process.stderr.write("transient empty model response without structured output\n");
      process.stdout.write(
        `${JSON.stringify({
          conversation_id: `conv-transient-${crypto.randomBytes(3).toString("hex")}`,
          status: "SUCCESS",
          response: "",
          duration_seconds: 0.08,
          num_turns: 1,
          usage: { input_tokens: 120, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 120 },
        })}\n`
      );
      return;
    }

    if (prompt.includes("[INVALID_SCHEMA_ONCE]") && !isRetryOrFallback) {
      process.stdout.write(
        `${JSON.stringify({
          conversation_id: `conv-badschema-${crypto.randomBytes(3).toString("hex")}`,
          status: "SUCCESS",
          response: JSON.stringify({ wrongField: true }),
          structured_output: { wrongField: true },
          duration_seconds: 0.07,
          num_turns: 1,
          usage: { input_tokens: 120, output_tokens: 15, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 135 },
        })}\n`
      );
      return;
    }

    const schemaWasFile = Boolean(flags.jsonSchema && !flags.jsonSchema.startsWith("{") && fs.existsSync(flags.jsonSchema));
    const schema = parseSchema(flags.jsonSchema);
    const structured = buildStructuredOutput(schema, flags, prompt);
    let responseText;
    if (prompt.includes("[BIG_OUTPUT]")) {
      responseText = `HEAD_MARKER_${"A".repeat(25_000)}_TAIL_MARKER`;
    } else if (structured) {
      responseText = JSON.stringify(structured);
    } else {
      responseText = JSON.stringify({
        prompt,
        promptLength: prompt.length,
        promptSource,
        schemaWasFile,
        cwd: process.cwd(),
        flags,
      });
    }

    const convId = flags.conversation || (flags.continue ? "conv-continued-last" : `conv-${crypto.randomBytes(4).toString("hex")}`);
    const envelope = {
      conversation_id: convId,
      status: "SUCCESS",
      response: responseText,
      duration_seconds: 0.12,
      num_turns: flags.conversation || flags.continue ? 2 : 1,
      ...(structured ? { structured_output: structured, json_schema: schema } : {}),
      usage: {
        input_tokens: 200,
        output_tokens: 50,
        thinking_tokens: 15,
        cache_read_tokens: 100,
        total_tokens: 250,
      },
    };
    process.stdout.write(`${JSON.stringify(envelope)}\n`);
    return;
  }

  process.stderr.write(`Unsupported mock agy invocation: ${argv.join(" ")}\n`);
  process.exit(2);
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err}\n`);
  process.exit(1);
});
