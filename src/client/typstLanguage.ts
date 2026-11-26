import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

interface TypstState {
  inBlockComment: boolean;
  inCodeBlock: boolean;
  inMath: boolean;
}

/**
 * Lightweight, accurate CodeMirror 6 StreamLanguage for Typst & Twyla templates.
 */
export const typstLanguage = StreamLanguage.define<TypstState>({
  startState: () => ({
    inBlockComment: false,
    inCodeBlock: false,
    inMath: false,
  }),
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
        stream.skipToEnd();
        return "heading";
      }
      if (stream.match(/^\s*[-+]\s+/)) {
        return "punctuation";
      }
      if (stream.match(/^\s*\d+\.\s+/)) {
        return "punctuation";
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
      return "escape";
    }

    // Math `$...$`
    if (stream.match("$")) {
      state.inMath = true;
      return "number";
    }

    // Strings
    if (stream.match(/"(?:\\.|[^"\\])*"/)) {
      return "string";
    }

    // Heading labels `<foo-bar>`
    if (stream.match(/<[a-zA-Z0-9_-]+>/)) {
      return "labelName";
    }

    // Typst keywords & function calls `#set`, `#import`, `#show`, `#let`, `#context`, `#image`, `#link`, `#footnote`, etc.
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

    // Bold `*...*`
    if (stream.match(/\*[^*\n]+\*/)) {
      return "strong";
    }

    // Italic `_..._`
    if (stream.match(/_[^_\n]+_/)) {
      return "emphasis";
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
