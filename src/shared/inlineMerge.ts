/**
 * Pure-TypeScript 3-way inline merge builder for VS Code-style conflict & incoming-change blocks.
 *
 * Given (base, ours, theirs):
 *  - Lines changed ONLY in `ours` stay cleanly in place (no markers).
 *  - Lines changed ONLY in `theirs` (external/agent edits) are wrapped in an
 *    inline Incoming block (`Current (Yours)` vs `Incoming (Disk)`) so the user can
 *    visually review & accept/reject each change inline in CodeMirror, or accept all in one click.
 *  - Lines changed differently in BOTH `ours` and `theirs` are wrapped in an
 *    inline Conflict block (`Current Change (Conflict)` vs `Incoming Change (Conflict)`).
 */

export interface DiffHunk {
  baseStart: number;
  baseEnd: number; // exclusive
  replacement: string[];
}

export interface InlineMergeOutput {
  inlineContent: string;
  autoMergedContent: string;
  cleanIncomingCount: number;
  conflictCount: number;
  hasConflicts: boolean;
}

/**
 * Compute minimal line-level edit operations from `a` to `b` using Myers' O(ND) diff
 * with a clean fallback for very large diverging files.
 */
export function diffLineHunks(a: string[], b: string[]): DiffHunk[] {
  const n = a.length;
  const m = b.length;

  // Trim shared prefix and suffix first so small edits in large files are O(1)
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    a[n - 1 - suffix] === b[m - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, n - suffix);
  const bMid = b.slice(prefix, m - suffix);
  if (aMid.length === 0 && bMid.length === 0) return [];

  const ops = myersDiffOps(aMid, bMid);
  const hunks: DiffHunk[] = [];

  let ai = 0;
  let bi = 0;
  let cur: DiffHunk | null = null;

  for (const op of ops) {
    if (op === "eq") {
      if (cur) {
        hunks.push(cur);
        cur = null;
      }
      ai++;
      bi++;
    } else if (op === "del") {
      if (!cur) cur = { baseStart: prefix + ai, baseEnd: prefix + ai, replacement: [] };
      cur.baseEnd = prefix + ai + 1;
      ai++;
    } else {
      if (!cur) cur = { baseStart: prefix + ai, baseEnd: prefix + ai, replacement: [] };
      cur.replacement.push(bMid[bi]);
      bi++;
    }
  }
  if (cur) hunks.push(cur);
  return hunks;
}

type EditOp = "eq" | "del" | "ins";

function myersDiffOps(a: string[], b: string[]): EditOp[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (max === 0) return [];

  // Guard against pathological O(ND) memory on huge completely rewritten files
  if (max > 4000) {
    return [
      ...Array<EditOp>(n).fill("del"),
      ...Array<EditOp>(m).fill("ins"),
    ];
  }

  const offset = max;
  let v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];

  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        break outer;
      }
    }
  }

  // Backtrack
  const ops: EditOp[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prev[offset + k - 1] < prev[offset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[offset + prevK];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      ops.push("eq");
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push("ins");
      y--;
    } else {
      ops.push("del");
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push("eq");
    x--;
    y--;
  }
  while (x > 0) {
    ops.push("del");
    x--;
  }
  while (y > 0) {
    ops.push("ins");
    y--;
  }
  ops.reverse();
  return ops;
}

function splitLinesPreservingNewline(text: string): { lines: string[]; trailingNewline: boolean } {
  const norm = text.replace(/\r\n/g, "\n");
  if (norm === "") return { lines: [], trailingNewline: false };
  const trailingNewline = norm.endsWith("\n");
  const lines = norm.split("\n");
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline };
}

function applyHunksToSlice(base: string[], start: number, end: number, hunks: DiffHunk[]): string[] {
  const out: string[] = [];
  let pos = start;
  for (const h of hunks) {
    if (h.baseStart > pos) {
      out.push(...base.slice(pos, h.baseStart));
    }
    out.push(...h.replacement);
    pos = h.baseEnd;
  }
  if (pos < end) {
    out.push(...base.slice(pos, end));
  }
  return out;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hunksOverlap(a: DiffHunk, b: DiffHunk): boolean {
  // Pure insertions at the exact same point overlap
  if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) {
    return a.baseStart === b.baseStart;
  }
  if (a.baseStart === a.baseEnd) {
    return a.baseStart >= b.baseStart && a.baseStart <= b.baseEnd;
  }
  if (b.baseStart === b.baseEnd) {
    return b.baseStart >= a.baseStart && b.baseStart <= a.baseEnd;
  }
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}

export function buildInlineMergeDocument(opts: {
  base: string;
  ours: string;
  theirs: string;
}): InlineMergeOutput {
  const bSplit = splitLinesPreservingNewline(opts.base);
  const oSplit = splitLinesPreservingNewline(opts.ours);
  const tSplit = splitLinesPreservingNewline(opts.theirs);

  const base = bSplit.lines;
  const ourHunks = diffLineHunks(base, oSplit.lines);
  const theirHunks = diffLineHunks(base, tSplit.lines);

  const inlineLines: string[] = [];
  const autoLines: string[] = [];
  let cleanIncomingCount = 0;
  let conflictCount = 0;

  let oi = 0;
  let ti = 0;
  let basePos = 0;

  while (oi < ourHunks.length || ti < theirHunks.length) {
    const oh = oi < ourHunks.length ? ourHunks[oi] : null;
    const th = ti < theirHunks.length ? theirHunks[ti] : null;

    if (oh && (!th || (oh.baseEnd < th.baseStart && !hunksOverlap(oh, th)))) {
      // Only `ours` changed this region -> keep Liam's edits cleanly with no markers
      if (oh.baseStart > basePos) {
        const unchanged = base.slice(basePos, oh.baseStart);
        inlineLines.push(...unchanged);
        autoLines.push(...unchanged);
      }
      inlineLines.push(...oh.replacement);
      autoLines.push(...oh.replacement);
      basePos = oh.baseEnd;
      oi++;
      continue;
    }

    if (th && (!oh || (th.baseEnd < oh.baseStart && !hunksOverlap(oh, th)))) {
      // Only `theirs` (disk/agent) changed this region -> show inline VS Code Incoming block
      if (th.baseStart > basePos) {
        const unchanged = base.slice(basePos, th.baseStart);
        inlineLines.push(...unchanged);
        autoLines.push(...unchanged);
      }
      const currentSlice = base.slice(th.baseStart, th.baseEnd);
      cleanIncomingCount++;
      inlineLines.push("<<<<<<< Current (Yours)");
      inlineLines.push(...currentSlice);
      inlineLines.push("=======");
      inlineLines.push(...th.replacement);
      inlineLines.push(">>>>>>> Incoming (Disk)");

      autoLines.push(...th.replacement);
      basePos = th.baseEnd;
      ti++;
      continue;
    }

    // Overlapping cluster: collect all transitively overlapping hunks from both sides
    const clusterOurs: DiffHunk[] = [oh!];
    const clusterTheirs: DiffHunk[] = [th!];
    let clusterStart = Math.min(oh!.baseStart, th!.baseStart);
    let clusterEnd = Math.max(oh!.baseEnd, th!.baseEnd);
    oi++;
    ti++;

    let expanded = true;
    while (expanded) {
      expanded = false;
      while (oi < ourHunks.length && ourHunks[oi].baseStart <= clusterEnd) {
        clusterOurs.push(ourHunks[oi]);
        clusterEnd = Math.max(clusterEnd, ourHunks[oi].baseEnd);
        oi++;
        expanded = true;
      }
      while (ti < theirHunks.length && theirHunks[ti].baseStart <= clusterEnd) {
        clusterTheirs.push(theirHunks[ti]);
        clusterEnd = Math.max(clusterEnd, theirHunks[ti].baseEnd);
        ti++;
        expanded = true;
      }
    }

    if (clusterStart > basePos) {
      const unchanged = base.slice(basePos, clusterStart);
      inlineLines.push(...unchanged);
      autoLines.push(...unchanged);
    }

    const oursSlice = applyHunksToSlice(base, clusterStart, clusterEnd, clusterOurs);
    const theirsSlice = applyHunksToSlice(base, clusterStart, clusterEnd, clusterTheirs);

    if (arraysEqual(oursSlice, theirsSlice)) {
      // Both made the exact same edit -> no conflict
      inlineLines.push(...oursSlice);
      autoLines.push(...oursSlice);
    } else {
      conflictCount++;
      const block = [
        "<<<<<<< Current Change (Conflict)",
        ...oursSlice,
        "=======",
        ...theirsSlice,
        ">>>>>>> Incoming Change (Conflict)",
      ];
      inlineLines.push(...block);
      autoLines.push(...block);
    }
    basePos = clusterEnd;
  }

  if (basePos < base.length) {
    const rest = base.slice(basePos);
    inlineLines.push(...rest);
    autoLines.push(...rest);
  }

  const trailing = oSplit.trailingNewline || tSplit.trailingNewline ? "\n" : "";
  return {
    inlineContent: inlineLines.join("\n") + (inlineLines.length > 0 ? trailing : ""),
    autoMergedContent: autoLines.join("\n") + (autoLines.length > 0 ? trailing : ""),
    cleanIncomingCount,
    conflictCount,
    hasConflicts: conflictCount > 0,
  };
}
