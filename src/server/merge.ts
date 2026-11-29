import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MergeHunk, ThreeWayMergeResult } from "../shared/types";

const MARKER_OURS = "<<<<<<< Yours (Editor)";
const MARKER_BASE = "||||||| Base";
const MARKER_SEP = "=======";
const MARKER_THEIRS = ">>>>>>> Disk (External)";

/**
 * Parse `git merge-file -p --diff3` output into structured common/conflict hunks.
 */
export function parseDiff3Output(merged: string): MergeHunk[] {
  const lines = merged.split("\n");
  const hunks: MergeHunk[] = [];
  let commonBuf: string[] = [];
  let conflictId = 0;

  const flushCommon = () => {
    if (commonBuf.length > 0) {
      hunks.push({ kind: "common", text: commonBuf.join("\n") });
      commonBuf = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    if (lines[i] === MARKER_OURS) {
      flushCommon();
      i++;
      const oursLines: string[] = [];
      const baseLines: string[] = [];
      const theirsLines: string[] = [];
      let section: "ours" | "base" | "theirs" = "ours";

      while (i < lines.length && lines[i] !== MARKER_THEIRS) {
        if (lines[i] === MARKER_BASE && section === "ours") {
          section = "base";
        } else if (lines[i] === MARKER_SEP && (section === "ours" || section === "base")) {
          section = "theirs";
        } else if (section === "ours") {
          oursLines.push(lines[i]);
        } else if (section === "base") {
          baseLines.push(lines[i]);
        } else {
          theirsLines.push(lines[i]);
        }
        i++;
      }
      if (i < lines.length && lines[i] === MARKER_THEIRS) i++;

      hunks.push({
        kind: "conflict",
        id: conflictId++,
        ours: oursLines.join("\n"),
        base: baseLines.join("\n"),
        theirs: theirsLines.join("\n"),
      });
    } else {
      commonBuf.push(lines[i]);
      i++;
    }
  }
  flushCommon();
  return hunks;
}

/**
 * Perform a real 3-way merge using `git merge-file --diff3`, plus compute a unified diff
 * of what changed externally on disk (`base` -> `theirs`).
 */
export async function threeWayMergeText(opts: {
  base: string;
  ours: string;
  theirs: string;
}): Promise<ThreeWayMergeResult> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "betwix-merge-"));
  const basePath = path.join(tmpDir, "base");
  const oursPath = path.join(tmpDir, "ours");
  const theirsPath = path.join(tmpDir, "theirs");

  try {
    fs.writeFileSync(basePath, opts.base, "utf8");
    fs.writeFileSync(oursPath, opts.ours, "utf8");
    fs.writeFileSync(theirsPath, opts.theirs, "utf8");

    const [mergeProc, diffProc] = [
      Bun.spawn(
        [
          "git",
          "merge-file",
          "-p",
          "--diff3",
          "-L",
          "Yours (Editor)",
          "-L",
          "Base",
          "-L",
          "Disk (External)",
          oursPath,
          basePath,
          theirsPath,
        ],
        { stdout: "pipe", stderr: "pipe", stdin: "ignore" }
      ),
      Bun.spawn(["git", "diff", "--no-index", "--no-color", "-U3", basePath, theirsPath], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      }),
    ];

    const [mergedContent, mergeStderr, mergeExit, rawDiff] = await Promise.all([
      new Response(mergeProc.stdout).text(),
      new Response(mergeProc.stderr).text(),
      mergeProc.exited,
      new Response(diffProc.stdout).text(),
    ]);
    await diffProc.exited;

    if (mergeExit < 0) {
      throw new Error(`git merge-file failed: ${mergeStderr.trim()}`);
    }

    const hunks = parseDiff3Output(mergedContent);
    const conflictCount = hunks.filter((h) => h.kind === "conflict").length;

    // Clean temporary file paths out of the unified diff header
    const diskDiff = rawDiff
      .replace(/^diff --git .*\nindex .*\n--- .*\n\+\+\+ .*\n/m, "--- Base (last saved)\n+++ Disk (external)\n")
      .trim();

    return {
      hasConflicts: conflictCount > 0 || mergeExit > 0,
      conflictCount,
      mergedContent,
      hunks,
      diskDiff,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
