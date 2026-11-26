import { Dialect, LocalLinter, SuggestionKind } from "harper.js";
import { binaryInlined } from "harper.js/binaryInlined";
import type { GrammarCheckResponse, GrammarLint, GrammarSuggestion } from "../shared/types";
import {
  loadIgnoredLintKeys,
  loadPersonalDictionary,
  saveIgnoredLintKeys,
  savePersonalDictionary,
  type InternalConfig,
} from "./config";

let linterPromise: Promise<LocalLinter> | null = null;

async function getHarperLinter(): Promise<LocalLinter> {
  if (!linterPromise) {
    linterPromise = (async () => {
      const linter = new LocalLinter({
        binary: binaryInlined,
        dialect: Dialect.American,
      });
      await linter.setup();
      // Tune default config for Typst blog prose:
      // Disable noisy spacing/line-wrap rules that conflict with hard-wrapped 80-col prose
      const cfg = await linter.getLintConfig();
      const tuned = { ...cfg };
      for (const noisyRule of [
        "Spaces",
        "LongSentences",
        "SentenceCapitalization",
        "UnclosedQuotes",
      ]) {
        if (noisyRule in tuned) tuned[noisyRule] = false;
      }
      await linter.setLintConfig(tuned);
      const words = loadPersonalDictionary();
      if (words.length > 0) {
        await linter.importWords(words);
      }
      return linter;
    })();
  }
  return linterPromise;
}

export async function addWordToDictionary(word: string): Promise<string[]> {
  const clean = word.trim();
  if (!clean) return loadPersonalDictionary();
  const next = savePersonalDictionary([...loadPersonalDictionary(), clean]);
  if (linterPromise) {
    const linter = await linterPromise;
    await linter.importWords([clean]);
  }
  return next;
}

export async function removeWordFromDictionary(word: string): Promise<string[]> {
  const clean = word.trim().toLowerCase();
  const next = savePersonalDictionary(
    loadPersonalDictionary().filter((w) => w.toLowerCase() !== clean)
  );
  if (linterPromise) {
    const linter = await linterPromise;
    await linter.clearWords();
    if (next.length > 0) await linter.importWords(next);
  }
  return next;
}

export function ignoreLintKey(key: string): string[] {
  return saveIgnoredLintKeys([...loadIgnoredLintKeys(), key]);
}

function offsetToLineCol(text: string, offset: number): { line: number; col: number } {
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, col: offset - lastNl };
}

/**
 * Scan from an opening delimiter (`(`, `{`, `[`) at `openIdx` to its matching closing
 * delimiter, respecting quoted strings and comments. Returns index AFTER closing char.
 */
function findBalancedEnd(source: string, openIdx: number): number {
  const open = source[openIdx];
  const close = open === "(" ? ")" : open === "{" ? "}" : open === "[" ? "]" : "";
  if (!close) return openIdx + 1;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return source.length;
}

/**
 * Detect ranges in Typst source that are non-prose code/HTML/URLs/paths so we suppress
 * false-positive spell/grammar lints inside Typst HTML builders (`#html.elem(...)`),
 * `#let` blocks, `#context { ... }` scripts, attributes, URLs, labels, math, and code.
 */
export function findIgnoredCodeRanges(source: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];

  // 1. Balanced Typst HTML blocks like `#html.elem(...)`, `#html.div(...)`, `#html.span(...)`,
  //    `#raw-html(...)`, `#asset.*(...)` — keep `#html.blockquote[...]` checked as prose!
  const htmlBlockRe = /#(?:html\.(?!blockquote\b)[a-zA-Z0-9_-]+|raw-html|asset\.[a-zA-Z0-9_-]+)\s*\(/g;
  let hm: RegExpExecArray | null;
  while ((hm = htmlBlockRe.exec(source)) !== null) {
    const openIdx = hm.index + hm[0].length - 1;
    let end = findBalancedEnd(source, openIdx);
    // Also swallow immediately trailing content block `[...]` on `#html.span(class: "...")[...]`
    // if it's part of an inline html.* helper call
    ranges.push([hm.index, end]);
    htmlBlockRe.lastIndex = end;
  }

  // 2. Balanced `#let <name>... = ...` declarations (multi-line dicts, closures, context blocks)
  const letBlockRe = /^#let\s+[a-zA-Z0-9_-]+(?:\([^)]*\))?\s*=\s*(?:context\s*)?([({])/gm;
  let lm: RegExpExecArray | null;
  while ((lm = letBlockRe.exec(source)) !== null) {
    const openIdx = lm.index + lm[0].length - 1;
    const end = findBalancedEnd(source, openIdx);
    ranges.push([lm.index, end]);
    letBlockRe.lastIndex = end;
  }

  // 3. Single-line `#let` statements (e.g. `#let viz-dir = "/assets/..."`)
  const letLineRe = /^#let\s+[^\n]+$/gm;
  while ((lm = letLineRe.exec(source)) !== null) {
    ranges.push([lm.index, lm.index + lm[0].length]);
  }

  // 4. Balanced `attrs: (...)` dictionaries anywhere in Typst
  const attrsRe = /\battrs\s*:\s*\(/g;
  let am: RegExpExecArray | null;
  while ((am = attrsRe.exec(source)) !== null) {
    const openIdx = am.index + am[0].length - 1;
    const end = findBalancedEnd(source, openIdx);
    ranges.push([am.index, end]);
    attrsRe.lastIndex = end;
  }

  // 5. Pattern-based non-prose ranges
  const patterns: RegExp[] = [
    // URLs and domain names like https://..., blog.lwarfield.dev, neal.fun
    /https?:\/\/[^\s)"\]>]+/g,
    /\b[a-z0-9-]+\.(?:dev|com|org|net|io|fun|pub|ai|gov|edu)(?:\/[^\s)"\]>]*)?/gi,
    // Asset/template file paths like "/assets/...", "/templates/..."
    /"\/(?:assets|templates|sass|scripts)\/[^"]*"/g,
    // HTML/CSS attribute values: class: "...", id: "...", style: "...", data-*: "...", role: "..."
    /\b(?:class|id|style|role|type|href|src|rel|kind|output|data-[a-z0-9_-]+|aria-[a-z0-9_-]+)\s*:\s*"(?:\\.|[^"\\])*"/gi,
    // Typst heading labels <my-label>
    /<[a-zA-Z0-9_-]+>/g,
    // Fenced code blocks ```...```
    /```[\s\S]*?```/g,
    // Inline raw `...`
    /`[^`\n]+`/g,
    // Inline/block math $...$
    /\$[^$]+\$/g,
    // Single-line comments // ...
    /(^|\s)\/\/[^\n]*/gm,
    // Block comments /* ... */
    /\/\*[\s\S]*?\*\//g,
    // `#import ...` and `#show ...` lines
    /^#(?:import|show)\b.*$/gm,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) {
      ranges.push([m.index, m.index + m[0].length]);
    }
  }
  return ranges;
}

function overlapsAny(from: number, to: number, ranges: Array<[number, number]>): boolean {
  for (const [a, b] of ranges) {
    if (from < b && to > a) return true;
  }
  return false;
}

function mapSeverity(kind: string): "error" | "warning" | "info" {
  const lower = kind.toLowerCase();
  if (lower === "spelling" || lower === "typo") return "error";
  if (
    lower === "grammar" ||
    lower === "agreement" ||
    lower === "repetition" ||
    lower === "wordorder" ||
    lower === "boundaryerror" ||
    lower === "malapropism" ||
    lower === "miscellaneous" ||
    lower === "usage"
  ) {
    return "warning";
  }
  return "info";
}

function makeIgnoreKey(problemText: string, message: string): string {
  return `${problemText.toLowerCase()}::${message}`;
}

export async function checkTypstGrammar(
  cfg: InternalConfig,
  source: string,
  filePath?: string
): Promise<GrammarCheckResponse> {
  const start = performance.now();
  const isTypst = !filePath || filePath.endsWith(".typ");
  if (!isTypst) {
    return { lints: [], durationMs: 0, engines: [] };
  }

  const ignoredKeys = new Set(loadIgnoredLintKeys());
  const ignoredRanges = findIgnoredCodeRanges(source);
  const engines: string[] = ["Harper (Typst)"];
  const lints: GrammarLint[] = [];

  const linter = await getHarperLinter();
  const rawLints = await linter.lint(source, { language: "typst", dedup: true });

  for (let idx = 0; idx < rawLints.length; idx++) {
    const raw = rawLints[idx];
    try {
      const span = raw.span();
      // harper.js v3.2+ already returns UTF-16 code-unit indices matching JS string.slice / CodeMirror offsets
      const from = span.start;
      const to = span.end;
      const problemText = source.slice(from, to);
      const kind = raw.lint_kind();
      const kindPretty = raw.lint_kind_pretty();
      const message = raw.message();

      // Skip empty/whitespace-only formatting noise
      if (!problemText.trim()) continue;
      // Skip anything overlapping HTML blocks, #let, URLs, file paths, labels, math, comments, code blocks
      if (overlapsAny(from, to, ignoredRanges)) continue;
      // Skip ignored lints
      const ignoreKey = makeIgnoreKey(problemText, message);
      if (ignoredKeys.has(ignoreKey)) continue;
      // Skip Typst attribute keys like `left-label`, `right-alt`, `aria-label`, `data-viz`
      const afterSlice = source.slice(to, to + 3);
      if (afterSlice.trimStart().startsWith(":")) continue;

      const suggestions: GrammarSuggestion[] = raw.suggestions().map((s) => {
        const sk = s.kind();
        const kindStr: GrammarSuggestion["kind"] =
          sk === SuggestionKind.Remove
            ? "remove"
            : sk === SuggestionKind.InsertAfter
              ? "insert_after"
              : "replace";
        const text = s.get_replacement_text();
        s.free();
        return { kind: kindStr, text };
      });

      const { line, col } = offsetToLineCol(source, from);
      const ctxStart = Math.max(0, from - 32);
      const ctxEnd = Math.min(source.length, to + 32);

      lints.push({
        id: `harper:${from}:${to}:${idx}`,
        from,
        to,
        line,
        col,
        kind,
        kindPretty,
        severity: mapSeverity(kind),
        message,
        problemText,
        contextBefore: source.slice(ctxStart, from).replace(/\s+/g, " "),
        contextAfter: source.slice(to, ctxEnd).replace(/\s+/g, " "),
        suggestions,
        source: "harper",
      });
    } finally {
      raw.free();
    }
  }

  // Optional LanguageTool check if configured in Settings
  let warning: string | undefined;
  if (cfg.languageToolUrl) {
    try {
      const ltLints = await runLanguageToolCheck(
        cfg.languageToolUrl,
        source,
        ignoredRanges,
        ignoredKeys
      );
      engines.push("LanguageTool");
      for (const lt of ltLints) {
        const dup = lints.some((h) => h.from < lt.to && h.to > lt.from);
        if (!dup) lints.push(lt);
      }
    } catch (err) {
      warning = `LanguageTool check failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  lints.sort((a, b) => a.from - b.from);
  return {
    lints,
    durationMs: Math.round(performance.now() - start),
    engines,
    warning,
  };
}

async function runLanguageToolCheck(
  endpointUrl: string,
  source: string,
  ignoredRanges: Array<[number, number]>,
  ignoredKeys: Set<string>
): Promise<GrammarLint[]> {
  const chars = [...source];
  let masked = "";
  let pos = 0;
  for (const ch of chars) {
    const nextPos = pos + ch.length;
    if (overlapsAny(pos, nextPos, ignoredRanges)) {
      masked += ch === "\n" ? "\n" : " ".repeat(ch.length);
    } else {
      masked += ch;
    }
    pos = nextPos;
  }

  const form = new URLSearchParams();
  form.set("text", masked);
  form.set("language", "en-US");

  const res = await fetch(endpointUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    matches?: Array<{
      offset: number;
      length: number;
      message: string;
      shortMessage?: string;
      replacements?: Array<{ value: string }>;
      rule?: { category?: { name?: string }; issueType?: string };
    }>;
  };

  const out: GrammarLint[] = [];
  for (let i = 0; i < (data.matches ?? []).length; i++) {
    const m = data.matches![i];
    const from = m.offset;
    const to = m.offset + m.length;
    const problemText = source.slice(from, to);
    if (!problemText.trim()) continue;
    if (overlapsAny(from, to, ignoredRanges)) continue;
    if (ignoredKeys.has(makeIgnoreKey(problemText, m.message))) continue;

    const { line, col } = offsetToLineCol(source, from);
    const kind = m.rule?.issueType ?? "Grammar";
    out.push({
      id: `lt:${from}:${to}:${i}`,
      from,
      to,
      line,
      col,
      kind,
      kindPretty: m.rule?.category?.name ?? "Grammar",
      severity: kind === "misspelling" ? "error" : "warning",
      message: m.message,
      problemText,
      contextBefore: source.slice(Math.max(0, from - 32), from).replace(/\s+/g, " "),
      contextAfter: source.slice(to, Math.min(source.length, to + 32)).replace(/\s+/g, " "),
      suggestions: (m.replacements ?? []).slice(0, 5).map((r) => ({
        kind: "replace",
        text: r.value,
      })),
      source: "languagetool",
    });
  }
  return out;
}
