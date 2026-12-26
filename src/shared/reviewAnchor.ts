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

interface CandidateMatch {
  from: number;
  to: number;
  matchType: "exact" | "whitespace";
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

function isHorizontalWs(ch: number): boolean {
  return ch === 32 || ch === 9;
}

function isAnyWs(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13;
}

/**
 * Find whitespace-flexible matches in O(N) time without leading/trailing `\s+`
 * regex backtracking, and without crossing paragraph breaks (`\n\n`) unless
 * the quote itself contains a blank line at that separator.
 */
function findWhitespaceMatches(docText: string, quote: string): CandidateMatch[] {
  if (!/\s/.test(quote)) return [];

  // Split into alternating non-ws tokens and ws separators
  const tokens: string[] = [];
  const seps: string[] = [];
  let leadWs = "";
  let trailWs = "";

  const firstNonWs = quote.search(/\S/);
  if (firstNonWs === -1) return [];
  const lastNonWs = quote.search(/\S\s*$/);
  leadWs = quote.slice(0, firstNonWs);
  const core = quote.slice(firstNonWs, lastNonWs + 1);
  trailWs = quote.slice(lastNonWs + 1);

  const reTok = /(\S+)(\s+)?/g;
  let tm: RegExpExecArray | null;
  while ((tm = reTok.exec(core)) !== null) {
    tokens.push(tm[1]);
    if (tm[2] !== undefined) seps.push(tm[2]);
  }
  if (tokens.length === 0) return [];

  // Build regex for core ONLY (starts with escaped literal token -> zero leading backtracking!)
  let pattern = escapeRegExp(tokens[0]);
  for (let i = 1; i < tokens.length; i++) {
    const sep = seps[i - 1] ?? " ";
    const hasBlankLine = /\r?\n[ \t]*\r?\n/.test(sep);
    // Allow horizontal ws or at most a single line break unless the quote itself had a blank line
    const sepPattern = hasBlankLine
      ? "[ \\t]*(?:\\r?\\n[ \\t]*){2,}"
      : "(?:[ \\t]+|[ \\t]*\\r?\\n[ \\t]*)";
    pattern += sepPattern + escapeRegExp(tokens[i]);
  }

  const re = new RegExp(pattern, "g");
  const matches: CandidateMatch[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(docText)) !== null && matches.length < 200) {
    let from = m.index;
    let to = m.index + m[0].length;

    // Handle leading/trailing whitespace deterministically without backtracking
    if (leadWs.length > 0) {
      const leadHasNl = /\n/.test(leadWs);
      let p = from;
      if (leadHasNl) {
        while (p > 0 && isAnyWs(docText.charCodeAt(p - 1)) && from - p < leadWs.length + 4) {
          p--;
        }
      } else {
        while (p > 0 && isHorizontalWs(docText.charCodeAt(p - 1)) && from - p < leadWs.length) {
          p--;
        }
      }
      if (p === from) {
        re.lastIndex = m.index + 1;
        continue;
      }
      from = p;
    }

    if (trailWs.length > 0) {
      const trailHasNl = /\n/.test(trailWs);
      let p = to;
      if (trailHasNl) {
        while (p < docText.length && isAnyWs(docText.charCodeAt(p)) && p - to < trailWs.length + 4) {
          p++;
        }
      } else {
        while (p < docText.length && isHorizontalWs(docText.charCodeAt(p)) && p - to < trailWs.length) {
          p++;
        }
      }
      if (p === to) {
        re.lastIndex = m.index + 1;
        continue;
      }
      to = p;
    }

    matches.push({ from, to, matchType: "whitespace" });
    if (m[0].length === 0) re.lastIndex++;
  }

  return matches;
}

interface ScoredCandidate extends CandidateMatch {
  score: number;
  contextMatched: boolean;
  line: number;
}

function scoreCandidate(
  docText: string,
  cand: CandidateMatch,
  anchor: ReviewAnchor,
  lineStarts: number[]
): ScoredCandidate {
  let score = cand.matchType === "exact" ? 100 : 0;
  let contextMatched = false;

  if (anchor.before && anchor.before.length > 0) {
    const rawBefore = docText.slice(Math.max(0, cand.from - anchor.before.length - 16), cand.from);
    if (rawBefore.endsWith(anchor.before)) {
      score += 1000;
      contextMatched = true;
    } else {
      const normExpected = normalizeWs(anchor.before);
      const normActual = normalizeWs(rawBefore);
      if (normExpected && normActual.endsWith(normExpected)) {
        score += 650;
        contextMatched = true;
      }
    }
  }

  if (anchor.after && anchor.after.length > 0) {
    const rawAfter = docText.slice(cand.to, Math.min(docText.length, cand.to + anchor.after.length + 16));
    if (rawAfter.startsWith(anchor.after)) {
      score += 1000;
      contextMatched = true;
    } else {
      const normExpected = normalizeWs(anchor.after);
      const normActual = normalizeWs(rawAfter);
      if (normExpected && normActual.startsWith(normExpected)) {
        score += 650;
        contextMatched = true;
      }
    }
  }

  const line = offsetToLine(lineStarts, cand.from);
  if (typeof anchor.lineHint === "number" && Number.isFinite(anchor.lineHint) && anchor.lineHint > 0) {
    const dist = Math.abs(line - anchor.lineHint);
    score += 500 / (1 + dist);
  }

  return { ...cand, score, contextMatched, line };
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
  const pool = new Map<string, CandidateMatch>();

  // Collect exact matches
  let searchFrom = 0;
  let exactCount = 0;
  while (searchFrom <= docText.length && exactCount < 200) {
    const idx = docText.indexOf(quote, searchFrom);
    if (idx === -1) break;
    const from = idx;
    const to = idx + quote.length;
    pool.set(`${from}:${to}`, { from, to, matchType: "exact" });
    exactCount++;
    searchFrom = idx + Math.max(1, quote.length);
  }

  // Collect whitespace-flexible matches into the SAME pool so a wrapped match with
  // matching context/lineHint beats an unrelated exact match elsewhere in the file
  if (/\s/.test(quote)) {
    for (const m of findWhitespaceMatches(docText, quote)) {
      const key = `${m.from}:${m.to}`;
      if (!pool.has(key)) {
        pool.set(key, m);
      }
    }
  }

  if (pool.size === 0) return null;

  const hasContext = Boolean(
    (anchor.before && anchor.before.length > 0) || (anchor.after && anchor.after.length > 0)
  );
  const hasLineHint =
    typeof anchor.lineHint === "number" && Number.isFinite(anchor.lineHint) && anchor.lineHint > 0;

  const scored = Array.from(pool.values()).map((c) =>
    scoreCandidate(docText, c, anchor, lineStarts)
  );

  // If explicit before/after context was supplied, require at least one candidate to match context;
  // otherwise the original passage was edited and we must mark the item outdated instead of silently
  // moving to an unrelated copy of `quote`.
  const eligible = hasContext ? scored.filter((c) => c.contextMatched) : scored;
  if (eligible.length === 0) {
    return null;
  }

  eligible.sort((a, b) => b.score - a.score || a.from - b.from);
  const best = eligible[0];

  const tiedAtTop =
    eligible.length > 1 && Math.abs(eligible[1].score - best.score) < 1e-6;
  const ambiguous =
    tiedAtTop || (eligible.length > 1 && !hasContext && !hasLineHint);

  const endLine = offsetToLine(lineStarts, Math.max(best.from, best.to - 1));
  const { contextBefore, contextAfter } = extractContext(docText, best.from, best.to);
  return {
    from: best.from,
    to: best.to,
    line: best.line,
    endLine,
    matchedText: docText.slice(best.from, best.to),
    matchType: best.matchType,
    ambiguous,
    contextBefore,
    contextAfter,
  };
}

export function resolveReviewAnchor(
  docText: string,
  anchor: ReviewAnchor | null
): ResolvedReviewAnchor | null {
  if (!anchor || !anchor.quote) return null;
  return resolveWithLineStarts(docText, anchor, buildLineStarts(docText));
}

export function resolveReviewItems(docText: string, items: ReviewItem[]): ResolvedReviewItem[] {
  const normalizedDoc = docText.replace(/\r\n?/g, "\n");
  const lineStarts = buildLineStarts(normalizedDoc);
  return items.map((item) => {
    const hasQuote = Boolean(item.anchor && item.anchor.quote.length > 0);
    const normalizedAnchor: ReviewAnchor | null = hasQuote && item.anchor
      ? {
          ...item.anchor,
          quote: item.anchor.quote.replace(/\r\n?/g, "\n"),
          ...(item.anchor.before ? { before: item.anchor.before.replace(/\r\n?/g, "\n") } : {}),
          ...(item.anchor.after ? { after: item.anchor.after.replace(/\r\n?/g, "\n") } : {}),
        }
      : null;
    const resolvedAnchor = normalizedAnchor
      ? resolveWithLineStarts(normalizedDoc, normalizedAnchor, lineStarts)
      : null;
    return {
      ...item,
      resolvedAnchor,
      outdated: hasQuote && resolvedAnchor === null,
    };
  });
}

function tokenizeForDiff(text: string): string[] {
  // Unicode-aware tokenization: keeps accented letters and surrogate-pair emoji intact
  return text.match(/[\p{L}\p{N}\p{M}_']+|\s+|[^\s\p{L}\p{N}\p{M}_']/gu) ?? [];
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
