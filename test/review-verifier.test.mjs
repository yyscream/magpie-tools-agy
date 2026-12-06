import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyReviewResult } from "../lib/review-verifier.mjs";

function makeTempWorkspaces() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-rv-"));
  const cwd = path.join(root, "workspace");
  const extraDir = path.join(root, "extra-dir");
  const outsideDir = path.join(root, "outside-secret");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(path.join(cwd, "src", "a.mjs"), "line1\nline2\nline3\n", "utf8");
  fs.writeFileSync(path.join(cwd, "src", "b.mjs"), "export const b = 2;\n", "utf8");
  fs.writeFileSync(path.join(extraDir, "shared.mjs"), "line1\nline2\nline3\nline4", "utf8");
  // 工作区外的真实敏感文件：若无防护可能被 fs.statSync / fs.readFileSync 越权探测到存在性和行数
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret-1\ntop-secret-2\n", "utf8");

  return { root, cwd, extraDir, outsideDir };
}

function makeFinding(overrides = {}) {
  return {
    severity: "P1",
    category: "correctness",
    title: "Test finding",
    file: "src/a.mjs",
    line: 2,
    mechanism: "Test mechanism",
    triggerCondition: "Always",
    evidence: "src/a.mjs:2",
    impact: "Test impact",
    confidence: "high",
    suggestion: "Fix",
    verification: "Read file",
    ...overrides,
  };
}

test("v6 §5：零 finding、一个 finding、多个 finding 的本地核验语义一致", () => {
  const { root, cwd } = makeTempWorkspaces();
  try {
    const existingDiff = [
      "diff --git a/src/a.mjs b/src/a.mjs",
      "--- a/src/a.mjs",
      "+++ b/src/a.mjs",
      "@@ -1 +1 @@",
      "+line1",
    ].join("\n");

    const zero = verifyReviewResult(
      { overallVerdict: "approve", counts: { p0: 0, p1: 0, p2: 0 }, findings: [] },
      { cwd, diff: existingDiff, hasDiff: true }
    );
    assert.equal(zero.status, "passed");
    assert.equal(zero.countsVerified, true);
    assert.equal(zero.pathsVerified, true);
    assert.equal(zero.findingFilesChecked, 0);
    assert.equal(zero.findingPathsVerified, null);
    assert.equal(zero.diffFilesCount, 1);
    assert.equal(zero.diffExistingFilesCount, 1);
    assert.equal(zero.diffPathsVerified, true);

    const one = verifyReviewResult(
      {
        overallVerdict: "comment",
        counts: { p0: 0, p1: 1, p2: 0 },
        findings: [makeFinding({ file: "src/a.mjs", line: 2 })],
      },
      { cwd, diff: existingDiff, hasDiff: true }
    );
    assert.equal(one.status, "passed");
    assert.equal(one.findingFilesChecked, 1);
    assert.equal(one.findingPathsVerified, true);

    const many = verifyReviewResult(
      {
        overallVerdict: "request_changes",
        counts: { p0: 1, p1: 1, p2: 0 },
        findings: [
          makeFinding({ severity: "P0", file: "src/a.mjs", line: 1 }),
          makeFinding({ severity: "P1", file: "src/b.mjs", line: 1 }),
        ],
      },
      { cwd, diff: existingDiff, hasDiff: true }
    );
    assert.equal(many.status, "passed");
    assert.equal(many.findingFilesChecked, 2);
    assert.equal(many.existingFilesCount, 2);
    assert.equal(many.findingPathsVerified, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("v6 §5：diff 文件全部存在 / 全部缺失 / 部分存在，且 overallVerdict=approve 时部分存在仍返回 partial", () => {
  const { root, cwd } = makeTempWorkspaces();
  try {
    const allPresentDiff = [
      "diff --git a/src/a.mjs b/src/a.mjs",
      "--- a/src/a.mjs",
      "+++ b/src/a.mjs",
      "diff --git a/src/b.mjs b/src/b.mjs",
      "--- a/src/b.mjs",
      "+++ b/src/b.mjs",
    ].join("\n");
    const allMissingDiff = [
      "diff --git a/ghost/one.mjs b/ghost/one.mjs",
      "+++ b/ghost/one.mjs",
      "diff --git a/ghost/two.mjs b/ghost/two.mjs",
      "+++ b/ghost/two.mjs",
    ].join("\n");
    const partialDiff = [
      "diff --git a/src/a.mjs b/src/a.mjs",
      "+++ b/src/a.mjs",
      "diff --git a/ghost/missing.mjs b/ghost/missing.mjs",
      "+++ b/ghost/missing.mjs",
    ].join("\n");

    const baseReview = { overallVerdict: "approve", counts: { p0: 0, p1: 0, p2: 0 }, findings: [] };

    const rAll = verifyReviewResult(baseReview, { cwd, diff: allPresentDiff, hasDiff: true });
    assert.equal(rAll.status, "passed");
    assert.equal(rAll.diffFilesCount, 2);
    assert.equal(rAll.diffExistingFilesCount, 2);
    assert.equal(rAll.diffMissingFilesCount, 0);
    assert.equal(rAll.diffPathsVerified, true);
    assert.equal(rAll.diffOnlyWithoutLocalFiles, false);

    const rNone = verifyReviewResult(baseReview, { cwd, diff: allMissingDiff, hasDiff: true });
    assert.equal(rNone.status, "partial");
    assert.equal(rNone.diffFilesCount, 2);
    assert.equal(rNone.diffExistingFilesCount, 0);
    assert.equal(rNone.diffMissingFilesCount, 2);
    assert.equal(rNone.diffPathsVerified, false);
    assert.equal(rNone.diffOnlyWithoutLocalFiles, true);
    assert.equal(rNone.pathsVerified, false);

    // 部分 diff 存在、部分缺失且 overallVerdict=approve：必须为 partial（不能误判为 passed）
    const rPartial = verifyReviewResult(baseReview, { cwd, diff: partialDiff, hasDiff: true });
    assert.equal(rPartial.status, "partial");
    assert.equal(rPartial.diffFilesCount, 2);
    assert.equal(rPartial.diffExistingFilesCount, 1);
    assert.equal(rPartial.diffMissingFilesCount, 1);
    assert.equal(rPartial.diffPathsVerified, false);
    assert.equal(rPartial.diffOnlyWithoutLocalFiles, false);
    assert.equal(rPartial.pathsVerified, false);
    assert.equal(rPartial.pathVerificationState, "failed");
    assert.ok(rPartial.consistencyWarnings.some((w) => /not found/i.test(w)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("v6 §5：finding 引用文件与 diff 文件不同 & 文件存在但 finding 行号越界", () => {
  const { root, cwd } = makeTempWorkspaces();
  try {
    const diffAOnly = ["diff --git a/src/a.mjs b/src/a.mjs", "--- a/src/a.mjs", "+++ b/src/a.mjs"].join("\n");

    // 1. diff 为 src/a.mjs，finding 引用真实存在的 src/b.mjs 与不存在的 src/missing.mjs
    const diffMismatch = verifyReviewResult(
      {
        overallVerdict: "request_changes",
        counts: { p0: 1, p1: 1, p2: 0 },
        findings: [
          makeFinding({ severity: "P0", file: "src/b.mjs", line: 1 }),
          makeFinding({ severity: "P1", file: "src/missing.mjs", line: 3 }),
        ],
      },
      { cwd, diff: diffAOnly, hasDiff: true }
    );
    assert.equal(diffMismatch.diffFilesCount, 1);
    assert.equal(diffMismatch.diffExistingFilesCount, 1);
    assert.equal(diffMismatch.diffPathsVerified, true);
    assert.equal(diffMismatch.findingFilesChecked, 2);
    assert.equal(diffMismatch.existingFilesCount, 1);
    assert.equal(diffMismatch.missingFilesCount, 1);
    assert.equal(diffMismatch.findingPathsVerified, false);
    assert.equal(diffMismatch.pathsVerified, false);
    assert.equal(diffMismatch.status, "partial");

    // 2. 文件 src/a.mjs 存在但行号越界
    const outOfRange = verifyReviewResult(
      {
        overallVerdict: "comment",
        counts: { p0: 0, p1: 1, p2: 0 },
        findings: [makeFinding({ file: "src/a.mjs", line: 999 })],
      },
      { cwd, diff: diffAOnly, hasDiff: true }
    );
    assert.equal(outOfRange.existingFilesCount, 1);
    assert.equal(outOfRange.outOfRangeLinesCount, 1);
    assert.equal(outOfRange.findingPathsVerified, false);
    assert.equal(outOfRange.pathsVerified, false);
    assert.equal(outOfRange.status, "partial");
    assert.equal(outOfRange.findingChecks[0].fileExists, true);
    assert.equal(outOfRange.findingChecks[0].lineInRange, false);
    assert.equal(outOfRange.findingChecks[0].lineCheck, "out_of_range");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("v6 §5：cwd/addDirs 之外的路径绝不越权检查（绝对路径与 ../ 逃逸路径均拦截），加入 addDirs 后允许核验", () => {
  const { root, cwd, extraDir, outsideDir } = makeTempWorkspaces();
  try {
    const secretAbs = path.join(outsideDir, "secret.txt");
    const extraAbs = path.join(extraDir, "shared.mjs");

    // 即使 secret.txt 在磁盘上真实存在，因为不在 cwd/addDirs 内，绝不能探测出 fileExists=true 或 totalLines
    const blockedOutside = verifyReviewResult(
      {
        overallVerdict: "request_changes",
        counts: { p0: 1, p1: 1, p2: 0 },
        findings: [
          makeFinding({ severity: "P0", file: secretAbs, line: 1 }),
          makeFinding({ severity: "P1", file: "../outside-secret/secret.txt", line: 2 }),
        ],
      },
      {
        cwd,
        diff: `--- a/../outside-secret/secret.txt\n+++ b/../outside-secret/secret.txt\n@@ -1 +1 @@\n+x`,
        hasDiff: true,
      }
    );

    assert.equal(blockedOutside.outsideWorkspaceFilesCount, 2);
    assert.equal(blockedOutside.diffOutsideWorkspaceFilesCount, 1);
    assert.equal(blockedOutside.existingFilesCount, 0);
    assert.equal(blockedOutside.findingPathsVerified, false);
    assert.equal(blockedOutside.diffPathsVerified, false);
    assert.equal(blockedOutside.pathsVerified, false);
    assert.equal(blockedOutside.status, "partial");

    for (const check of blockedOutside.findingChecks) {
      assert.equal(check.outsideWorkspace, true);
      assert.equal(check.inWorkspace, false);
      assert.equal(check.fileExists, null, "must never leak existence of files outside cwd/addDirs");
      assert.equal(check.totalLines, null, "must never read lines of files outside cwd/addDirs");
      assert.equal(check.lineCheck, "outside_workspace");
    }
    assert.equal(blockedOutside.diffFileChecks[0].outsideWorkspace, true);
    assert.equal(blockedOutside.diffFileChecks[0].fileExists, null);

    // 若明确将 extraDir 加入 addDirs，则允许正常核验 extraDir 内文件
    const allowedExtra = verifyReviewResult(
      {
        overallVerdict: "comment",
        counts: { p0: 0, p1: 1, p2: 0 },
        findings: [makeFinding({ file: extraAbs, line: 3 })],
      },
      { cwd, addDirs: [extraDir], files: [extraAbs], hasFiles: true }
    );
    assert.equal(allowedExtra.outsideWorkspaceFilesCount, 0);
    assert.equal(allowedExtra.existingFilesCount, 1);
    assert.equal(allowedExtra.findingChecks[0].inWorkspace, true);
    assert.equal(allowedExtra.findingChecks[0].fileExists, true);
    assert.equal(allowedExtra.findingChecks[0].totalLines, 4);
    assert.equal(allowedExtra.findingChecks[0].lineCheck, "valid");
    assert.equal(allowedExtra.status, "passed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
