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
  // Reset linter so removed word takes effect immediately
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

/**
 * Build a table mapping Unicode scalar index (char index from Rust/Harper)
 * to UTF-16 code unit index (JS string index / CodeMirror document offset).
 */
function buildCharToUtf16Map(text: string): number[] {
  const map: number[] = [];
  let utf16 = 0;
  for (const ch of text) {
    map.push(utf16);
    utf16 += ch.length;
  }
  map.push(utf16);
  return map;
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
 * Detect ranges in Typst source that are non-prose metadata/code/URLs so we can
 * filter out false-positive spelling/grammar warnings inside paths, URLs, labels,
 * or code arguments while still checking prose in body, titles, descriptions, captions, and footnotes.
 */
function findIgnoredCodeRanges(source: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const patterns: RegExp[] = [
    // URLs and domain names like https://..., blog.lwarfield.dev, neal.fun
    /https?:\/\/[^\s)"\]>]+/g,
    /\b[a-z0-9-]+\.(?:dev|com|org|net|io|fun|pub|ai|gov|edu)(?:\/[^\s)"\]>]*)?/gi,
    // Asset/template file paths like "/assets/...", "/templates/..."
    /"\/(?:assets|templates|sass|scripts)\/[^"]*"/g,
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
    // `#import ...` lines
    /^#import\b.*$/gm,
    // `#show: ...` lines
    /^#show\b.*$/gm,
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
  const charToUtf16 = buildCharToUtf16Map(source);
  const engines: string[] = ["Harper (Typst)"];
  const lints: GrammarLint[] = [];

  const linter = await getHarperLinter();
  const rawLints = await linter.lint(source, { language: "typst", dedup: true });

  for (let idx = 0; idx < rawLints.length; idx++) {
    const raw = rawLints[idx];
    try {
      const span = raw.span();
      const from = charToUtf16[span.start] ?? span.start;
      const to = charToUtf16[span.end] ?? span.end;
      const problemText = source.slice(from, to);
      const kind = raw.lint_kind();
      const kindPretty = raw.lint_kind_pretty();
      const message = raw.message();

      // Skip empty/whitespace-only formatting noise
      if (!problemText.trim()) continue;
      // Skip anything overlapping URLs, file paths, labels, math, comments, code blocks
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
      const ltLints = await runLanguageToolCheck(cfg.languageToolUrl, source, ignoredRanges, ignoredKeys);
      engines.push("LanguageTool");
      // Deduplicate against Harper spans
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
  // Mask ignored ranges with spaces of identical length so offsets match 1:1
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
