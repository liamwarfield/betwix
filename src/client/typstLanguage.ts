import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

interface TypstState {
  inBlockComment: boolean;
  inCodeBlock: boolean;
  inMath: boolean;
  inEmphasis: boolean;
  inStrong: boolean;
  inRaw: boolean;
  inString: boolean;
  /** Paren nesting inside a `#call(...)`, where strings may span lines. */
  argDepth: number;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[a-zA-Z0-9]/.test(ch);
}

/** Style of plain markup text, which may be bold, italic, or both. */
function markupStyle(state: TypstState): string | null {
  if (state.inStrong) return state.inEmphasis ? "strong emphasis" : "strong";
  return state.inEmphasis ? "emphasis" : null;
}

/**
 * CodeMirror 6 StreamLanguage for Typst & Twyla templates.
 *
 * The tokenizer only ever sees one line at a time, so any construct that can be
 * soft-wrapped (`*strong*`, `_emphasis_`, inline raw, math, argument strings)
 * must be tracked in the state rather than matched with a single regex. All of
 * these reset on blank lines so an unclosed delimiter can't restyle the rest of
 * the document.
 */
export const typstLanguage = StreamLanguage.define<TypstState>({
  startState: () => ({
    inBlockComment: false,
    inCodeBlock: false,
    inMath: false,
    inEmphasis: false,
    inStrong: false,
    inRaw: false,
    inString: false,
    argDepth: 0,
  }),
  copyState: (state) => ({ ...state }),
  blankLine(state) {
    state.inEmphasis = false;
    state.inStrong = false;
    state.inMath = false;
    state.inRaw = false;
    state.inString = false;
    state.argDepth = 0;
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

    if (state.inRaw) {
      if (stream.skipTo("`")) {
        stream.next();
        state.inRaw = false;
      } else {
        stream.skipToEnd();
      }
      return "monospace";
    }

    if (state.inString) {
      if (stream.match(/^(?:\\.|[^"\\])*"/)) {
        state.inString = false;
      } else {
        stream.skipToEnd();
      }
      return "string";
    }

    // Start of line headings: `= Heading`, `== Subheading`, etc.
    if (stream.sol()) {
      if (stream.match(/^=+\s+/)) {
        state.inEmphasis = false;
        state.inStrong = false;
        stream.skipToEnd();
        return "heading";
      }
      if (stream.match(/^\s*(?:[-+]|\d+\.)\s+/)) {
        return "punctuation";
      }
    }

    // Bare URLs, so that `//` isn't read as a comment or `_` as emphasis
    if (stream.match(/^https?:\/\/[^\s[\]()"]*[^\s[\]()"_*.,]/)) {
      return markupStyle(state);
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

    // Inline raw code (two backticks are an empty raw element)
    if (stream.match("``")) {
      return "monospace";
    }
    if (stream.match("`")) {
      state.inRaw = true;
      return "monospace";
    }

    // Escaped characters
    if (stream.match(/^\\./)) {
      return markupStyle(state) ?? "escape";
    }

    // Math `$...$`
    if (stream.match("$")) {
      state.inMath = true;
      return "number";
    }

    // `*strong*` and `_emphasis_` delimiters. Inside a word (`snake_case`, `2*b`)
    // they are literal text, and an opening one must be followed by its content.
    const ch = stream.peek();
    if (ch === "*" || ch === "_") {
      const key = ch === "*" ? "inStrong" : "inEmphasis";
      const prev = stream.string[stream.pos - 1];
      const next = stream.string[stream.pos + 1];
      stream.next();
      if (isWordChar(prev) && isWordChar(next)) return markupStyle(state);
      if (state[key]) {
        const style = markupStyle(state);
        state[key] = false;
        return style;
      }
      if (next !== undefined && !/\s/.test(next) && next !== ch) state[key] = true;
      return markupStyle(state);
    }

    // Parens of `#call(...)` / `#set element(...)`
    if (ch === "(") {
      stream.next();
      const before = stream.string.slice(0, stream.pos);
      if (state.argDepth > 0 || /#(?:(?:set|show|let)\s+)?[\w.-]+\($/.test(before)) {
        state.argDepth++;
      }
      return markupStyle(state);
    }
    if (ch === ")") {
      stream.next();
      if (state.argDepth > 0) state.argDepth--;
      return markupStyle(state);
    }

    // Strings. Prose quotes look the same, so only call arguments may wrap lines
    // and quotes in bold/italic prose keep the surrounding style.
    if (ch === '"' && (state.argDepth > 0 || !markupStyle(state))) {
      if (stream.match(/^"(?:\\.|[^"\\])*"/)) return "string";
      if (state.argDepth > 0) {
        state.inString = true;
        stream.skipToEnd();
        return "string";
      }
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

    if (state.argDepth > 0 || !markupStyle(state)) {
      // Named parameters like `title:`, `alt:`, `left-label:`
      if (stream.match(/^[a-zA-Z][a-zA-Z0-9_-]*(?=\s*:)/)) {
        return "attributeName";
      }

      // Booleans / none / auto
      if (stream.match(/^(true|false|none|auto)\b/)) {
        return "atom";
      }
    }

    stream.next();
    return markupStyle(state);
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
