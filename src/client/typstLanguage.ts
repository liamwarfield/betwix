import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

interface TypstState {
  inBlockComment: boolean;
  inCodeBlock: boolean;
  inMath: boolean;
  inEmphasis: boolean;
  inStrong: boolean;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[a-zA-Z0-9]/.test(ch);
}

/**
 * CodeMirror 6 StreamLanguage for Typst & Twyla templates.
 * Supports multi-line `*strong*` and `_emphasis_` across soft line wraps
 * (respecting Typst's word-boundary rule for `_` and resetting on blank lines).
 */
export const typstLanguage = StreamLanguage.define<TypstState>({
  startState: () => ({
    inBlockComment: false,
    inCodeBlock: false,
    inMath: false,
    inEmphasis: false,
    inStrong: false,
  }),
  copyState: (state) => ({ ...state }),
  blankLine(state) {
    state.inEmphasis = false;
    state.inStrong = false;
    state.inMath = false;
  },
  token(stream, state) {
    if (state.inBlockComment) {
      if (stream.match("*/")) {
        state.inBlockComment = false;
      } else {
        stream.next();
      }
      return "comment";
    }

    if (state.inCodeBlock) {
      if (stream.match("```")) {
        state.inCodeBlock = false;
      } else {
        stream.next();
      }
      return "monospace";
    }

    if (state.inMath) {
      if (stream.match("$")) {
        state.inMath = false;
      } else {
        stream.next();
      }
      return "number";
    }

    // Start of line headings: `= Heading`, `== Subheading`, etc.
    if (stream.sol()) {
      if (stream.match(/^=+\s+/)) {
        state.inEmphasis = false;
        state.inStrong = false;
        stream.skipToEnd();
        return "heading";
      }
      if (!state.inEmphasis && !state.inStrong) {
        if (stream.match(/^\s*[-+]\s+/)) {
          return "punctuation";
        }
        if (stream.match(/^\s*\d+\.\s+/)) {
          return "punctuation";
        }
      }
    }

    // Comments
    if (stream.match("//")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match("/*")) {
      state.inBlockComment = true;
      return "comment";
    }

    // Fenced code blocks
    if (stream.match("```")) {
      state.inCodeBlock = true;
      return "monospace";
    }

    // Inline raw code
    if (stream.match(/`[^`\n]+`/)) {
      return "monospace";
    }

    // Escaped characters
    if (stream.match(/\\./)) {
      return state.inStrong ? "strong" : state.inEmphasis ? "emphasis" : "escape";
    }

    // Math `$...$`
    if (stream.match("$")) {
      state.inMath = true;
      return "number";
    }

    // Multi-line `_emphasis_` continuation
    if (state.inEmphasis) {
      while (!stream.eol()) {
        if (stream.match(/^\\./)) continue;
        if (stream.peek() === "_") {
          const after = stream.string[stream.pos + 1];
          stream.next();
          if (!isWordChar(after)) {
            state.inEmphasis = false;
            break;
          }
          continue;
        }
        stream.next();
      }
      return "emphasis";
    }

    // Multi-line `*strong*` continuation
    if (state.inStrong) {
      while (!stream.eol()) {
        if (stream.match(/^\\./)) continue;
        if (stream.peek() === "*") {
          stream.next();
          state.inStrong = false;
          break;
        }
        stream.next();
      }
      return "strong";
    }

    // Strings (leave Typst code/attribute strings green, except prose quotes wrapping emphasis like `"_gardner_"`)
    if (stream.peek() === '"') {
      const m = stream.match(/^"(?:\\.|[^"\\])*"/);
      if (m) return "string";
    }

    // Heading labels `<foo-bar>`
    if (stream.match(/<[a-zA-Z0-9_-]+>/)) {
      return "labelName";
    }

    // Typst keywords & function calls `#set`, `#import`, `#show`, `#let`, `#context`, etc.
    if (stream.match(/#(set|import|show|let|context|if|else|for|in|return|include)\b/)) {
      return "keyword";
    }
    if (stream.match(/#[a-zA-Z_][a-zA-Z0-9_.-]*/)) {
      return "variableName";
    }

    // Named parameters like `title:`, `alt:`, `left-label:`
    if (stream.match(/\b[a-zA-Z][a-zA-Z0-9_-]*(?=\s*:)/)) {
      return "attributeName";
    }

    // Start of `*strong*` (supports wrapping across lines; ignores `#import ...: *` and `a * b`)
    if (stream.peek() === "*") {
      const next = stream.string[stream.pos + 1];
      if (next !== undefined && !/\s/.test(next) && next !== "*") {
        stream.next();
        state.inStrong = true;
        while (!stream.eol()) {
          if (stream.match(/^\\./)) continue;
          if (stream.peek() === "*") {
            stream.next();
            state.inStrong = false;
            break;
          }
          stream.next();
        }
        return "strong";
      }
    }

    // Start of `_emphasis_` (Typst word-boundary rule: not preceded by word char, not followed by whitespace)
    if (stream.peek() === "_") {
      const prev = stream.pos > 0 ? stream.string[stream.pos - 1] : undefined;
      const next = stream.string[stream.pos + 1];
      if (!isWordChar(prev) && next !== undefined && !/\s/.test(next) && next !== "_") {
        stream.next();
        state.inEmphasis = true;
        while (!stream.eol()) {
          if (stream.match(/^\\./)) continue;
          if (stream.peek() === "_") {
            const after = stream.string[stream.pos + 1];
            stream.next();
            if (!isWordChar(after)) {
              state.inEmphasis = false;
              break;
            }
            continue;
          }
          stream.next();
        }
        return "emphasis";
      }
    }

    // Booleans / none / auto
    if (stream.match(/\b(true|false|none|auto)\b/)) {
      return "atom";
    }

    stream.next();
    return null;
  },
});

export const betwixHighlightStyle = syntaxHighlighting(
  HighlightStyle.define([
    { tag: t.heading, color: "var(--syn-heading)", fontWeight: "700" },
    { tag: t.keyword, color: "var(--syn-keyword)", fontWeight: "600" },
    { tag: t.variableName, color: "var(--syn-fn)" },
    { tag: t.attributeName, color: "var(--syn-attr)" },
    { tag: t.string, color: "var(--syn-string)" },
    { tag: t.comment, color: "var(--syn-comment)", fontStyle: "italic" },
    { tag: t.strong, color: "var(--syn-strong)", fontWeight: "700" },
    { tag: t.emphasis, color: "var(--syn-em)", fontStyle: "italic" },
    { tag: t.monospace, color: "var(--syn-code)", backgroundColor: "var(--syn-code-bg)" },
    { tag: t.labelName, color: "var(--syn-label)" },
    { tag: t.number, color: "var(--syn-math)" },
    { tag: t.atom, color: "var(--syn-atom)" },
    { tag: t.escape, color: "var(--syn-escape)" },
    { tag: t.punctuation, color: "var(--syn-punct)" },
  ])
);
