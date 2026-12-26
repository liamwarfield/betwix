import type {
  ResolvedReviewAnchor,
  ResolvedReviewItem,
  ReviewAnchor,
  ReviewItem,
} from "./types";

export interface DiffSegment {
  type: "equal" | "del" | "ins";
  text: string;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/** 1-based line number for a 0-based UTF-16 offset. */
function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function normalizeWs(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function scoreCandidate(
  docText: string,
  from: number,
  to: number,
  anchor: ReviewAnchor,
  lineStarts: number[]
): number {
  let score = 0;

  if (anchor.before && anchor.before.length > 0) {
    const rawBefore = docText.slice(Math.max(0, from - anchor.before.length - 16), from);
    if (rawBefore.endsWith(anchor.before)) {
      score += 1000;
    } else {
      const normExpected = normalizeWs(anchor.before);
      const normActual = normalizeWs(rawBefore);
      if (normExpected && normActual.endsWith(normExpected)) {
        score += 650;
      }
    }
  }

  if (anchor.after && anchor.after.length > 0) {
    const rawAfter = docText.slice(to, Math.min(docText.length, to + anchor.after.length + 16));
    if (rawAfter.startsWith(anchor.after)) {
      score += 1000;
    } else {
      const normExpected = normalizeWs(anchor.after);
      const normActual = normalizeWs(rawAfter);
      if (normExpected && normActual.startsWith(normExpected)) {
        score += 650;
      }
    }
  }

  if (typeof anchor.lineHint === "number" && Number.isFinite(anchor.lineHint) && anchor.lineHint > 0) {
    const line = offsetToLine(lineStarts, from);
    const dist = Math.abs(line - anchor.lineHint);
    score += 500 / (1 + dist);
  }

  return score;
}

function extractContext(docText: string, from: number, to: number): {
  contextBefore: string;
  contextAfter: string;
} {
  const ctxLen = 36;
  const rawBefore = docText.slice(Math.max(0, from - ctxLen), from);
  const rawAfter = docText.slice(to, Math.min(docText.length, to + ctxLen));
  const cleanBefore = rawBefore.replace(/\s*\n\s*/g, " ");
  const cleanAfter = rawAfter.replace(/\s*\n\s*/g, " ");
  return {
    contextBefore: cleanBefore,
    contextAfter: cleanAfter,
  };
}

function resolveWithLineStarts(
  docText: string,
  anchor: ReviewAnchor | null,
  lineStarts: number[]
): ResolvedReviewAnchor | null {
  if (!anchor || typeof anchor.quote !== "string" || anchor.quote.length === 0) {
    return null;
  }

  const quote = anchor.quote;

  // Pass 1: exact substring matches
  const exactMatches: Array<{ from: number; to: number }> = [];
  let searchFrom = 0;
  while (searchFrom <= docText.length && exactMatches.length < 200) {
    const idx = docText.indexOf(quote, searchFrom);
    if (idx === -1) break;
    exactMatches.push({ from: idx, to: idx + quote.length });
    searchFrom = idx + Math.max(1, quote.length);
  }

  if (exactMatches.length > 0) {
    let best = exactMatches[0];
    if (exactMatches.length > 1) {
      let bestScore = -1;
      for (const m of exactMatches) {
        const sc = scoreCandidate(docText, m.from, m.to, anchor, lineStarts);
        if (sc > bestScore) {
          bestScore = sc;
          best = m;
        }
      }
    }
    const line = offsetToLine(lineStarts, best.from);
    const endLine = offsetToLine(lineStarts, Math.max(best.from, best.to - 1));
    const { contextBefore, contextAfter } = extractContext(docText, best.from, best.to);
    return {
      from: best.from,
      to: best.to,
      line,
      endLine,
      matchedText: docText.slice(best.from, best.to),
      matchType: "exact",
      contextBefore,
      contextAfter,
    };
  }

  // Pass 2: whitespace-flexible match (survives line reflow / 80-col wrapping)
  if (/\s/.test(quote)) {
    const parts = quote.split(/\s+/).filter(Boolean);
    if (parts.length > 0) {
      const leadWs = /^\s/.test(quote) ? "\\s+" : "";
      const trailWs = /\s$/.test(quote) ? "\\s+" : "";
      const pattern = leadWs + parts.map(escapeRegExp).join("\\s+") + trailWs;
      const re = new RegExp(pattern, "g");
      const wsMatches: Array<{ from: number; to: number }> = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(docText)) !== null && wsMatches.length < 200) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        wsMatches.push({ from: m.index, to: m.index + m[0].length });
      }
      if (wsMatches.length > 0) {
        let best = wsMatches[0];
        if (wsMatches.length > 1) {
          let bestScore = -1;
          for (const cand of wsMatches) {
            const sc = scoreCandidate(docText, cand.from, cand.to, anchor, lineStarts);
            if (sc > bestScore) {
              bestScore = sc;
              best = cand;
            }
          }
        }
        const line = offsetToLine(lineStarts, best.from);
        const endLine = offsetToLine(lineStarts, Math.max(best.from, best.to - 1));
        const { contextBefore, contextAfter } = extractContext(docText, best.from, best.to);
        return {
          from: best.from,
          to: best.to,
          line,
          endLine,
          matchedText: docText.slice(best.from, best.to),
          matchType: "whitespace",
          contextBefore,
          contextAfter,
        };
      }
    }
  }

  return null;
}

export function resolveReviewAnchor(
  docText: string,
  anchor: ReviewAnchor | null
): ResolvedReviewAnchor | null {
  if (!anchor || !anchor.quote) return null;
  return resolveWithLineStarts(docText, anchor, buildLineStarts(docText));
}

export function resolveReviewItems(docText: string, items: ReviewItem[]): ResolvedReviewItem[] {
  const lineStarts = buildLineStarts(docText);
  return items.map((item) => {
    const hasQuote = Boolean(item.anchor && item.anchor.quote.length > 0);
    const resolvedAnchor = hasQuote
      ? resolveWithLineStarts(docText, item.anchor, lineStarts)
      : null;
    return {
      ...item,
      resolvedAnchor,
      outdated: hasQuote && resolvedAnchor === null,
    };
  });
}

function tokenizeForDiff(text: string): string[] {
  // Split into word tokens (keeping apostrophes/hyphens inside contractions intact), whitespace, and punctuation
  return text.match(/[A-Za-z0-9_']+|\s+|[^\sA-Za-z0-9_']/g) ?? [];
}

function coalesceSegments(segments: DiffSegment[]): DiffSegment[] {
  const out: DiffSegment[] = [];
  for (const seg of segments) {
    if (!seg.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.type === seg.type) {
      prev.text += seg.text;
    } else {
      out.push({ ...seg });
    }
  }
  return out;
}

/**
 * Compute a readable word-level inline diff between original and suggested text.
 */
export function computeInlineDiff(oldText: string, newText: string): DiffSegment[] {
  if (oldText === newText) {
    return oldText ? [{ type: "equal", text: oldText }] : [];
  }
  if (!oldText) return [{ type: "ins", text: newText }];
  if (!newText) return [{ type: "del", text: oldText }];

  const a = tokenizeForDiff(oldText);
  const b = tokenizeForDiff(newText);

  // Strip shared prefix and suffix tokens first
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  const segments: DiffSegment[] = [];
  if (prefix > 0) {
    segments.push({ type: "equal", text: a.slice(0, prefix).join("") });
  }

  // Use LCS for reasonably sized diffs; fall back to full replace on huge blocks
  if (aMid.length * bMid.length > 25_000) {
    if (aMid.length > 0) segments.push({ type: "del", text: aMid.join("") });
    if (bMid.length > 0) segments.push({ type: "ins", text: bMid.join("") });
  } else {
    const m = aMid.length;
    const n = bMid.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const width = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[i * width + j] = dp[(i + 1) * width + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * width + j];
          const right = dp[i * width + (j + 1)];
          dp[i * width + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        segments.push({ type: "equal", text: aMid[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        segments.push({ type: "del", text: aMid[i] });
        i++;
      } else {
        segments.push({ type: "ins", text: bMid[j] });
        j++;
      }
    }
    while (i < m) {
      segments.push({ type: "del", text: aMid[i++] });
    }
    while (j < n) {
      segments.push({ type: "ins", text: bMid[j++] });
    }
  }

  if (suffix > 0) {
    segments.push({ type: "equal", text: a.slice(a.length - suffix).join("") });
  }

  return coalesceSegments(segments);
}
