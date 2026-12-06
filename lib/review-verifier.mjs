import fs from "node:fs";
import path from "node:path";

const MAX_INSPECT_FILE_BYTES = 5 * 1024 * 1024;

/**
 * 从 unified diff 文本中解析涉及的真实文件路径（忽略 `/dev/null` 并保持顺序去重）。
 */
export function extractFilesFromDiff(diffText) {
  if (typeof diffText !== "string" || !diffText.trim()) return [];

  const seen = new Set();
  const files = [];
  const addPath = (raw) => {
    if (!raw) return;
    let p = raw.trim();
    if (!p || p === "/dev/null" || p === "dev/null") return;
    if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) {
      p = p.slice(1, -1);
    }
    if (/^(?:a|b)\//.test(p)) {
      p = p.slice(2);
    }
    p = p.trim();
    if (!p || p === "/dev/null") return;
    if (!seen.has(p)) {
      seen.add(p);
      files.push(p);
    }
  };

  for (const rawLine of diffText.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const gitMatch = line.match(/^diff --git\s+(?:"?a\/([^"\s]+)"?|a\/(\S+))\s+(?:"?b\/([^"\s]+)"?|b\/(\S+))$/);
    if (gitMatch) {
      const aPath = gitMatch[1] || gitMatch[2];
      const bPath = gitMatch[3] || gitMatch[4];
      addPath(bPath || aPath);
      continue;
    }
    const plusMatch = line.match(/^\+\+\+\s+(.+)$/);
    if (plusMatch) {
      const target = plusMatch[1].split("\t")[0];
      if (target !== "/dev/null") {
        addPath(target);
      }
      continue;
    }
    const minusMatch = line.match(/^---\s+(.+)$/);
    if (minusMatch) {
      const target = minusMatch[1].split("\t")[0];
      if (target !== "/dev/null") {
        addPath(target);
      }
    }
  }

  return files;
}

/**
 * 在 cwd 及 addDirs 范围内解析目标文件路径。
 */
function resolveLocalFile(filePath, searchRoots) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    return { fileExists: false, resolvedPath: null, size: 0, inWorkspace: false };
  }

  const trimmed = filePath.trim();
  const candidates = [];
  if (path.isAbsolute(trimmed)) {
    candidates.push(path.resolve(trimmed));
  } else {
    for (const root of searchRoots) {
      candidates.push(path.resolve(root, trimmed));
    }
  }

  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        const inWorkspace = searchRoots.some((root) => {
          const rel = path.relative(root, candidate);
          return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
        });
        return {
          fileExists: true,
          resolvedPath: candidate,
          size: stat.size,
          inWorkspace,
        };
      }
    } catch {
      // 继续尝试下一个搜索根目录
    }
  }

  return { fileExists: false, resolvedPath: null, size: 0, inWorkspace: false };
}

/**
 * 统计文本文件的总行数（不超过 5 MiB 时统计，避免大二进制文件影响性能）。
 */
function countFileLines(filePath, fileSize) {
  if (fileSize > MAX_INSPECT_FILE_BYTES) return null;
  try {
    const content = fs.readFileSync(filePath, "utf8");
    if (content.length === 0) return 0;
    return content.split(/\r?\n/).length;
  } catch {
    return null;
  }
}

/**
 * 对 `review` 工具返回的结构化结果进行纯本地、零耗时的反幻觉预核验。
 *
 * v5 口径分离原则：
 * 1. finding 路径（`findingFilesChecked` / `findingPathsVerified`）与 diff 输入路径（`diffFilesCount` / `diffExistingFilesCount` / `diffMissingFilesCount` / `diffPathsVerified`）独立统计；
 * 2. `diffOnlyWithoutLocalFiles` 完全由 diff 文件存在性决定，绝不因 `findings` 为空而改变；
 * 3. 未检查或不具备本地文件核验条件时，绝不返回笼统的 `pathsVerified: true` / `status: "passed"`。
 */
export function verifyReviewResult(
  reviewObj,
  { cwd, addDirs = [], diff = "", hasDiff = false, files = [], hasFiles = false } = {}
) {
  if (!reviewObj || typeof reviewObj !== "object") return null;

  const searchRoots = [cwd, ...addDirs].filter(Boolean).map((d) => path.resolve(d));
  const findings = Array.isArray(reviewObj.findings) ? reviewObj.findings : [];
  const reportedCounts = {
    p0: Number.isInteger(reviewObj.counts?.p0) ? reviewObj.counts.p0 : null,
    p1: Number.isInteger(reviewObj.counts?.p1) ? reviewObj.counts.p1 : null,
    p2: Number.isInteger(reviewObj.counts?.p2) ? reviewObj.counts.p2 : null,
  };

  const actualCounts = { p0: 0, p1: 0, p2: 0 };
  const consistencyWarnings = [];
  const findingChecks = [];
  const lineCountCache = new Map();

  let existingFilesCount = 0;
  let missingFilesCount = 0;
  let outOfRangeLinesCount = 0;

  for (let i = 0; i < findings.length; i += 1) {
    const f = findings[i] ?? {};
    if (f.severity === "P0") actualCounts.p0 += 1;
    else if (f.severity === "P1") actualCounts.p1 += 1;
    else if (f.severity === "P2") actualCounts.p2 += 1;

    const resolved = resolveLocalFile(f.file, searchRoots);
    let totalLines = null;
    let lineInRange = null;
    let lineCheck = "unverified";

    if (resolved.fileExists) {
      existingFilesCount += 1;
      if (lineCountCache.has(resolved.resolvedPath)) {
        totalLines = lineCountCache.get(resolved.resolvedPath);
      } else {
        totalLines = countFileLines(resolved.resolvedPath, resolved.size);
        lineCountCache.set(resolved.resolvedPath, totalLines);
      }

      if (typeof f.line === "number" && Number.isInteger(f.line)) {
        if (f.line === 0) {
          lineInRange = true;
          lineCheck = "file_level";
        } else if (totalLines !== null) {
          if (f.line >= 1 && f.line <= totalLines) {
            lineInRange = true;
            lineCheck = "valid";
          } else {
            lineInRange = false;
            lineCheck = "out_of_range";
            outOfRangeLinesCount += 1;
            consistencyWarnings.push(
              `Finding #${i + 1} (${f.severity}) cites ${f.file}:${f.line}, but file only has ${totalLines} lines.`
            );
          }
        }
      }
    } else {
      missingFilesCount += 1;
      lineInRange = false;
      lineCheck = "file_missing";
      consistencyWarnings.push(
        `Finding #${i + 1} (${f.severity}) references non-existent file '${String(f.file ?? "")}' under cwd/addDirs.`
      );
    }

    findingChecks.push({
      index: i,
      severity: f.severity ?? null,
      file: f.file ?? null,
      line: f.line ?? null,
      fileExists: resolved.fileExists,
      inWorkspace: resolved.inWorkspace,
      resolvedPath: resolved.resolvedPath,
      totalLines,
      lineInRange,
      lineCheck,
    });
  }

  // 独立检查输入 diff 涉及的文件（完全独立于 findings 数量）
  const diffFiles = extractFilesFromDiff(diff);
  const diffFileChecks = [];
  let diffExistingFilesCount = 0;
  let diffMissingFilesCount = 0;
  for (const df of diffFiles) {
    const resolved = resolveLocalFile(df, searchRoots);
    if (resolved.fileExists) {
      diffExistingFilesCount += 1;
    } else {
      diffMissingFilesCount += 1;
    }
    diffFileChecks.push({
      file: df,
      fileExists: resolved.fileExists,
      inWorkspace: resolved.inWorkspace,
      resolvedPath: resolved.resolvedPath,
    });
  }

  const diffFilesCount = diffFiles.length;
  const diffPathsVerified = diffFilesCount > 0 ? diffMissingFilesCount === 0 : null;
  const findingFilesChecked = findings.length;
  const findingPathsVerified =
    findingFilesChecked > 0 ? missingFilesCount === 0 && outOfRangeLinesCount === 0 : null;

  const countsVerified =
    reportedCounts.p0 === actualCounts.p0 &&
    reportedCounts.p1 === actualCounts.p1 &&
    reportedCounts.p2 === actualCounts.p2;

  if (!countsVerified) {
    consistencyWarnings.unshift(
      `Reported counts (P0=${reportedCounts.p0}, P1=${reportedCounts.p1}, P2=${reportedCounts.p2}) ` +
        `do not match actual findings (P0=${actualCounts.p0}, P1=${actualCounts.p1}, P2=${actualCounts.p2}).`
    );
  }

  const inputHasDiff = Boolean(hasDiff || diffFilesCount > 0);
  const inputHasFiles = Boolean(hasFiles || (Array.isArray(files) && files.length > 0));

  // diffOnlyWithoutLocalFiles 严格由 diff 文件存在性决定，绝不因 findings 为空而变化
  const diffOnlyWithoutLocalFiles =
    inputHasDiff && !inputHasFiles
      ? diffFilesCount > 0
        ? diffExistingFilesCount === 0
        : findings.length > 0 && existingFilesCount === 0
      : false;

  const hasAnyPathTarget = diffFilesCount > 0 || findingFilesChecked > 0;
  let verificationScope;
  let unverifiedScopes = [];
  let pathsVerified;
  let pathVerificationState;

  if (!hasAnyPathTarget) {
    verificationScope = ["counts"];
    unverifiedScopes = ["paths"];
    pathsVerified = null;
    pathVerificationState = "not_checked";
  } else if (diffOnlyWithoutLocalFiles) {
    verificationScope = ["counts"];
    unverifiedScopes = ["paths"];
    pathsVerified = false;
    pathVerificationState = "unverified";
    consistencyWarnings.push(
      "Diff-only review input had no matching local files under cwd/addDirs; path and line checks could not be verified locally."
    );
  } else {
    verificationScope = ["counts", "paths"];
    const diffOk = diffPathsVerified !== false;
    const findingOk = findingPathsVerified !== false;
    pathsVerified = diffOk && findingOk;
    pathVerificationState = pathsVerified ? "verified" : "failed";
    if (diffMissingFilesCount > 0 && findingFilesChecked === 0) {
      consistencyWarnings.push(
        `Diff references ${diffMissingFilesCount} file(s) not found under cwd/addDirs.`
      );
    }
  }

  let status;
  if (!hasAnyPathTarget) {
    status = countsVerified ? "passed" : "failed";
  } else if (diffOnlyWithoutLocalFiles) {
    status = countsVerified ? "partial" : "failed";
  } else if (countsVerified && pathsVerified) {
    status = "passed";
  } else if (!countsVerified && !pathsVerified) {
    status = "failed";
  } else {
    status = "partial";
  }

  return {
    status,
    checksPerformed: true,
    countsVerified,
    pathsVerified,
    pathVerificationState,
    findingFilesChecked,
    findingPathsVerified,
    diffFilesCount,
    diffExistingFilesCount,
    diffMissingFilesCount,
    diffPathsVerified,
    verificationScope,
    ...(unverifiedScopes.length > 0 ? { unverifiedScopes } : {}),
    diffOnlyWithoutLocalFiles,
    reportedCounts,
    actualCounts,
    totalFindings: findings.length,
    existingFilesCount,
    missingFilesCount,
    outOfRangeLinesCount,
    consistencyWarnings,
    findingChecks,
    diffFileChecks,
  };
}
