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
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

const normalizeWs = (s: string) => s.replace(/\s+/g, " ").trim();
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isWs = (ch: number, includeNl: boolean) =>
  ch === 32 || ch === 9 || (includeNl && (ch === 10 || ch === 13));

/**
 * O(N) whitespace-flexible matcher: anchors on the first literal token to avoid
 * leading `\s+` backtracking, and never crosses paragraph breaks (`\n\n`) unless
 * the quote itself contains a blank line at that separator.
 */
function findWhitespaceMatches(docText: string, quote: string): CandidateMatch[] {
  const firstNonWs = quote.search(/\S/);
  if (firstNonWs === -1) return [];
  const lastNonWs = quote.search(/\S\s*$/);
  const leadWs = quote.slice(0, firstNonWs);
  const core = quote.slice(firstNonWs, lastNonWs + 1);
  const trailWs = quote.slice(lastNonWs + 1);

  const tokens: string[] = [];
  const seps: string[] = [];
  for (const m of core.matchAll(/(\S+)(\s+)?/g)) {
    tokens.push(m[1]);
    if (m[2] !== undefined) seps.push(m[2]);
  }
  if (tokens.length === 0) return [];

  let pattern = escapeRegExp(tokens[0]);
  for (let i = 1; i < tokens.length; i++) {
    const hasBlankLine = /\r?\n[ \t]*\r?\n/.test(seps[i - 1] ?? " ");
    pattern +=
      (hasBlankLine ? "[ \\t]*(?:\\r?\\n[ \\t]*){2,}" : "(?:[ \\t]+|[ \\t]*\\r?\\n[ \\t]*)") +
      escapeRegExp(tokens[i]);
  }

  const re = new RegExp(pattern, "g");
  const matches: CandidateMatch[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(docText)) !== null && matches.length < 2000) {
    let from = m.index;
    let to = m.index + m[0].length;
    if (leadWs) {
      const nl = leadWs.includes("\n");
      let p = from;
      const max = leadWs.length + (nl ? 4 : 0);
      while (p > 0 && from - p < max && isWs(docText.charCodeAt(p - 1), nl)) p--;
      if (p === from) {
        re.lastIndex = m.index + 1;
        continue;
      }
      from = p;
    }
    if (trailWs) {
      const nl = trailWs.includes("\n");
      let p = to;
      const max = trailWs.length + (nl ? 4 : 0);
      while (p < docText.length && p - to < max && isWs(docText.charCodeAt(p), nl)) p++;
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

function contextSideMatches(actual: string, expected: string, side: "before" | "after"): number {
  if (side === "before" ? actual.endsWith(expected) : actual.startsWith(expected)) return 1000;
  const normExp = normalizeWs(expected);
  if (!normExp) {
    const edge = side === "before" ? actual.slice(-1) : actual.slice(0, 1);
    return edge && /^\s$/.test(edge) ? 650 : 0;
  }
  const normAct = normalizeWs(actual);
  const ok = side === "before" ? normAct.endsWith(normExp) : normAct.startsWith(normExp);
  return ok ? 650 : 0;
}

function extractContext(docText: string, from: number, to: number) {
  return {
    contextBefore: docText.slice(Math.max(0, from - 36), from).replace(/\s*\n\s*/g, " "),
    contextAfter: docText.slice(to, Math.min(docText.length, to + 36)).replace(/\s*\n\s*/g, " "),
  };
}

function resolveWithLineStarts(
  docText: string,
  anchor: ReviewAnchor | null,
  lineStarts: number[],
  strictContext = true
): ResolvedReviewAnchor | null {
  if (!anchor?.quote) return null;
  const { quote, before, after, lineHint } = anchor;

  const pool = new Map<string, CandidateMatch>();
  for (let idx = 0, count = 0; count < 2000; ) {
    idx = docText.indexOf(quote, idx);
    if (idx === -1) break;
    pool.set(`${idx}:${idx + quote.length}`, { from: idx, to: idx + quote.length, matchType: "exact" });
    count++;
    idx += Math.max(1, quote.length);
  }
  if (/\s/.test(quote)) {
    for (const m of findWhitespaceMatches(docText, quote)) {
      const key = `${m.from}:${m.to}`;
      if (!pool.has(key)) pool.set(key, m);
    }
  }
  if (pool.size === 0) return null;

  const hasBefore = Boolean(before);
  const hasAfter = Boolean(after);
  const hasContext = hasBefore || hasAfter;
  const hasLineHint = typeof lineHint === "number" && Number.isFinite(lineHint) && lineHint > 0;

  const scored = Array.from(pool.values()).map((c) => {
    const bScore = hasBefore
      ? contextSideMatches(docText.slice(Math.max(0, c.from - before!.length - 16), c.from), before!, "before")
      : 0;
    const aScore = hasAfter
      ? contextSideMatches(docText.slice(c.to, Math.min(docText.length, c.to + after!.length + 16)), after!, "after")
      : 0;
    const line = offsetToLine(lineStarts, c.from);
    const lScore = hasLineHint ? 500 / (1 + Math.abs(line - lineHint!)) : 0;
    return {
      ...c,
      line,
      beforeMatched: bScore > 0,
      afterMatched: aScore > 0,
      score: (c.matchType === "exact" ? 100 : 0) + bScore + aScore + lScore,
    };
  });

  let eligible = hasContext
    ? scored.filter((c) => (!hasBefore || c.beforeMatched) && (!hasAfter || c.afterMatched))
    : scored;
  if (eligible.length === 0) {
    if (!strictContext && scored.length === 1) eligible = scored;
    else return null;
  }

  eligible.sort((a, b) => b.score - a.score || a.from - b.from);
  const best = eligible[0];

  let farHintMismatch = false;
  if (!hasContext && hasLineHint && Math.abs(best.line - lineHint!) > 40) {
    if (quote.length < 24) return null;
    farHintMismatch = true;
  }

  const ambiguous =
    farHintMismatch ||
    (eligible.length > 1 && Math.abs(eligible[1].score - best.score) < 1e-6) ||
    (eligible.length > 1 && !hasContext && !hasLineHint);

  return {
    from: best.from,
    to: best.to,
    line: best.line,
    endLine: offsetToLine(lineStarts, Math.max(best.from, best.to - 1)),
    matchedText: docText.slice(best.from, best.to),
    matchType: best.matchType,
    ambiguous,
    ...extractContext(docText, best.from, best.to),
  };
}

export function buildResolvedAnchorFromRange(
  docText: string,
  from: number,
  to: number
): ResolvedReviewAnchor | null {
  const doc = docText.replace(/\r\n?/g, "\n");
  const a = Math.max(0, Math.min(from, doc.length));
  const b = Math.max(a, Math.min(to, doc.length));
  if (a >= b) return null;
  const lineStarts = buildLineStarts(doc);
  return {
    from: a,
    to: b,
    line: offsetToLine(lineStarts, a),
    endLine: offsetToLine(lineStarts, Math.max(a, b - 1)),
    matchedText: doc.slice(a, b),
    matchType: "exact",
    ambiguous: false,
    ...extractContext(doc, a, b),
  };
}

export function resolveReviewAnchor(
  docText: string,
  anchor: ReviewAnchor | null,
  opts?: { strictContext?: boolean }
): ResolvedReviewAnchor | null {
  if (!anchor?.quote) return null;
  return resolveWithLineStarts(docText, anchor, buildLineStarts(docText), opts?.strictContext ?? true);
}

export function resolveReviewItems(docText: string, items: ReviewItem[]): ResolvedReviewItem[] {
  const doc = docText.replace(/\r\n?/g, "\n");
  const lineStarts = buildLineStarts(doc);
  return items.map((item) => {
    const a = item.anchor?.quote
      ? {
          ...item.anchor,
          quote: item.anchor.quote.replace(/\r\n?/g, "\n"),
          ...(item.anchor.before ? { before: item.anchor.before.replace(/\r\n?/g, "\n") } : {}),
          ...(item.anchor.after ? { after: item.anchor.after.replace(/\r\n?/g, "\n") } : {}),
        }
      : null;
    const resolvedAnchor = a
      ? resolveWithLineStarts(doc, a, lineStarts, item.kind === "suggestion")
      : null;
    return { ...item, resolvedAnchor, outdated: Boolean(a) && resolvedAnchor === null };
  });
}

export function computeInlineDiff(oldText: string, newText: string): DiffSegment[] {
  if (oldText === newText) return oldText ? [{ type: "equal", text: oldText }] : [];
  if (!oldText) return [{ type: "ins", text: newText }];
  if (!newText) return [{ type: "del", text: oldText }];

  const tokRe = /[\p{L}\p{N}\p{M}_']+|\s+|[^\s\p{L}\p{N}\p{M}_']/gu;
  const a = oldText.match(tokRe) ?? [];
  const b = newText.match(tokRe) ?? [];

  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

  const aMid = a.slice(pre, a.length - suf);
  const bMid = b.slice(pre, b.length - suf);
  const segs: DiffSegment[] = [];
  const push = (type: DiffSegment["type"], text: string) => {
    if (!text) return;
    const prev = segs[segs.length - 1];
    if (prev?.type === type) prev.text += text;
    else segs.push({ type, text });
  };

  if (pre > 0) push("equal", a.slice(0, pre).join(""));

  if (aMid.length * bMid.length > 25_000) {
    push("del", aMid.join(""));
    push("ins", bMid.join(""));
  } else {
    const m = aMid.length;
    const n = bMid.length;
    const w = n + 1;
    const dp = new Int32Array((m + 1) * w);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * w + j] =
          aMid[i] === bMid[j]
            ? dp[(i + 1) * w + j + 1] + 1
            : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        push("equal", aMid[i++]);
        j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
        push("del", aMid[i++]);
      } else {
        push("ins", bMid[j++]);
      }
    }
    while (i < m) push("del", aMid[i++]);
    while (j < n) push("ins", bMid[j++]);
  }

  if (suf > 0) push("equal", a.slice(a.length - suf).join(""));
  return segs;
}
