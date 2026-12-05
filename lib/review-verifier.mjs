import fs from "node:fs";
import path from "node:path";

const MAX_INSPECT_FILE_BYTES = 5 * 1024 * 1024;

/**
 * 在 cwd 及 addDirs 范围内解析 finding.file 指向的真实文件。
 */
function resolveFindingFile(filePath, searchRoots) {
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
 * 状态语义（绝不返回易误导的笼统 `verifiedLocally: true`）：
 * - `checksPerformed`: 是否执行了本地检查
 * - `countsVerified`: 模型报告的 P0/P1/P2 计数是否与 findings 实际条数一致
 * - `pathsVerified`: 所有 finding 的文件路径与行号是否均验证通过（未验证或存在缺失/越界时为 false）
 * - `verificationScope`: 实际完成有效核验的范围（如 `["counts", "paths"]` 或合成 diff 下的 `["counts"]`）
 * - `status`:
 *   - `"passed"`：仅当全部适用检查均通过时
 *   - `"partial"`：部分通过（如计数一致但有缺失文件/越界行号，或仅提供合成 diff 无法验证本地路径）
 *   - `"failed"`：计数与路径检查均未通过（或无可信通过项）
 */
export function verifyReviewResult(
  reviewObj,
  { cwd, addDirs = [], hasDiff = false, hasFiles = false } = {}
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

    const resolved = resolveFindingFile(f.file, searchRoots);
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

  // 区分仅提供 diff（无本地对应文件）的合成场景与完整工作区路径校验场景
  const diffOnlyWithoutLocalFiles =
    Boolean(hasDiff) && !hasFiles && findings.length > 0 && existingFilesCount === 0;

  let verificationScope;
  let unverifiedScopes = [];
  let pathsVerified;

  if (findings.length === 0) {
    verificationScope = ["counts"];
    pathsVerified = true;
  } else if (diffOnlyWithoutLocalFiles) {
    verificationScope = ["counts"];
    unverifiedScopes = ["paths"];
    pathsVerified = false;
    consistencyWarnings.push(
      "Diff-only review input had no matching local files under cwd/addDirs; path and line checks could not be verified locally."
    );
  } else {
    verificationScope = ["counts", "paths"];
    pathsVerified = missingFilesCount === 0 && outOfRangeLinesCount === 0;
  }

  let status;
  if (countsVerified && pathsVerified) {
    status = "passed";
  } else if (!countsVerified && (!pathsVerified || findings.length === 0)) {
    status = "failed";
  } else {
    status = "partial";
  }

  return {
    status,
    checksPerformed: true,
    countsVerified,
    pathsVerified,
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
  };
}
