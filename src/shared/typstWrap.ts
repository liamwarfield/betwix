/**
 * Paragraph-aware Typst prose wrapper (default 80 columns).
 *
 * Unlike a line-by-line wrapper (which splits an already-wrapped 85-char line into
 * an 80-char line + a 1-word orphan), this joins consecutive prose lines within each
 * paragraph or list item and reflows them cleanly to `width` columns while leaving
 * Typst code/HTML blocks, headings, comments, math, fenced code, and multi-line calls
 * untouched.
 */

const BLOCK_DIRECTIVE_RE =
  /^#(?:set|import|show|let|image|image-compare|carousel|slop-list|viz|quote|context|raw-html|html\.(?!blockquote\b)|asset\.)\b/;

const BARE_CALL_LINE_RE = /^#[a-zA-Z_][a-zA-Z0-9_-]*\s*$/;
const LIST_ITEM_RE = /^(\s*)([-+]|\d+\.)\s+(.*)$/;

function countDelimiterDelta(line: string, open: string, close: string): number {
  let delta = 0;
  let inString = false;
  let escaped = false;
  let inInlineRaw = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];

    if (!inString && !inInlineRaw && ch === "/" && next === "/") {
      break; // rest of line is comment
    }
    if (inInlineRaw) {
      if (ch === "`") inInlineRaw = false;
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === "`") {
      inInlineRaw = true;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) delta++;
    else if (ch === close) delta--;
  }
  return delta;
}

/**
 * Split prose text into wrap tokens while keeping inline raw `` `...` ``,
 * inline math `$...$`, and parenthesized Typst call arguments `#fn(...)` atomic
 * so we never break inside code/string arguments.
 */
function tokenizeProse(text: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    while (i < n && /\s/.test(text[i])) i++;
    if (i >= n) break;

    let tok = "";
    while (i < n && !/\s/.test(text[i])) {
      const ch = text[i];

      // Inline raw `...`
      if (ch === "`") {
        const end = text.indexOf("`", i + 1);
        if (end !== -1) {
          tok += text.slice(i, end + 1);
          i = end + 1;
          continue;
        }
      }

      // Inline math $...$
      if (ch === "$" && text[i - 1] !== "\\") {
        const end = text.indexOf("$", i + 1);
        if (end !== -1) {
          tok += text.slice(i, end + 1);
          i = end + 1;
          continue;
        }
      }

      // Parenthesized Typst call argument list like #link("https://...") or #footnote("don't @ me")
      if (ch === "(" && tok.includes("#")) {
        let depth = 0;
        let inStr = false;
        let esc = false;
        let j = i;
        for (; j < n; j++) {
          const c = text[j];
          if (inStr) {
            if (esc) esc = false;
            else if (c === "\\") esc = true;
            else if (c === '"') inStr = false;
          } else {
            if (c === '"') inStr = true;
            else if (c === "(") depth++;
            else if (c === ")") {
              depth--;
              if (depth === 0) {
                j++;
                break;
              }
            }
          }
        }
        tok += text.slice(i, j);
        i = j;
        continue;
      }

      tok += ch;
      i++;
    }

    if (tok) tokens.push(tok);
  }

  return tokens;
}

function wrapTokens(
  text: string,
  width: number,
  initialIndent: string,
  subsequentIndent: string
): string[] {
  const tokens = tokenizeProse(text);
  if (tokens.length === 0) return [initialIndent.trimEnd()];

  const lines: string[] = [];
  let current = initialIndent + tokens[0];

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (current.length + 1 + tok.length <= width) {
      current += " " + tok;
    } else {
      lines.push(current);
      current = subsequentIndent + tok;
    }
  }
  lines.push(current);
  return lines;
}

interface PendingBlock {
  initialIndent: string;
  subsequentIndent: string;
  parts: string[];
  trailingBackslash: boolean;
}

export function reflowTypstProse(source: string, width = 80): string {
  const hasTrailingNewline = source.endsWith("\n");
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  if (hasTrailingNewline) lines.pop();

  const out: string[] = [];
  let pending: PendingBlock | null = null;
  let inFence = false;
  let inBlockComment = false;
  let blockCodeDepth = 0;
  let inlineParenDepth = 0;

  const flush = () => {
    if (!pending) return;
    const joined = pending.parts.join(" ").replace(/\s+/g, " ").trim();
    const wrapped = wrapTokens(
      joined,
      width,
      pending.initialIndent,
      pending.subsequentIndent
    );
    if (pending.trailingBackslash && wrapped.length > 0) {
      wrapped[wrapped.length - 1] += " \\";
    }
    out.push(...wrapped);
    pending = null;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const trimmed = line.trim();

    // 1. Track fenced code blocks (including inside `[``` ... ```]`)
    const fenceCount = (line.match(/```/g) ?? []).length;
    if (inFence) {
      flush();
      out.push(line);
      if (fenceCount % 2 === 1) inFence = false;
      continue;
    }
    if (fenceCount % 2 === 1) {
      flush();
      out.push(line);
      inFence = true;
      continue;
    }

    // 2. Track block comments /* ... */
    if (inBlockComment) {
      flush();
      out.push(line);
      if (line.includes("*/")) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      flush();
      out.push(line);
      if (!line.includes("*/")) inBlockComment = true;
      continue;
    }

    // 3. Inside a multi-line code/HTML/directive call
    if (blockCodeDepth > 0) {
      flush();
      out.push(line);
      blockCodeDepth +=
        countDelimiterDelta(line, "(", ")") + countDelimiterDelta(line, "{", "}");
      if (blockCodeDepth < 0) blockCodeDepth = 0;
      continue;
    }

    // 4. Inside a multi-line inline parenthesized call (e.g. `#footnote("...\n...")` or `#image(\n...\n)`)
    if (inlineParenDepth > 0) {
      flush();
      out.push(line);
      inlineParenDepth += countDelimiterDelta(line, "(", ")");
      if (inlineParenDepth < 0) inlineParenDepth = 0;
      continue;
    }

    // 5. Blank line
    if (trimmed === "") {
      flush();
      out.push("");
      continue;
    }

    // 6. Headings, single-line comments, standalone math, standalone closing delimiters
    if (
      trimmed.startsWith("=") ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("$") ||
      trimmed === "]" ||
      trimmed === ")" ||
      trimmed === "}" ||
      trimmed === "])" ||
      trimmed === "})" ||
      BARE_CALL_LINE_RE.test(trimmed)
    ) {
      flush();
      out.push(line);
      continue;
    }

    // 7. Block directives (#set, #import, #show, #let, #image, #html.elem, #carousel, etc.)
    if (BLOCK_DIRECTIVE_RE.test(trimmed) || /^#html\.blockquote\s*\[$/.test(trimmed)) {
      flush();
      out.push(line);
      const delta =
        countDelimiterDelta(line, "(", ")") + countDelimiterDelta(line, "{", "}");
      if (delta > 0) blockCodeDepth = delta;
      continue;
    }

    // 8. If a prose line opens an unclosed `(` (like multi-line `#footnote("...")` or `#link(\n  "..."\n)`),
    //    keep it verbatim until the paren closes so we never mangle multi-line Typst arguments.
    const parenDelta = countDelimiterDelta(line, "(", ")");
    if (parenDelta > 0) {
      flush();
      out.push(line);
      inlineParenDepth = parenDelta;
      continue;
    }

    // 9. List item start (`- `, `+ `, `1. `)
    const listMatch = LIST_ITEM_RE.exec(line);
    if (listMatch) {
      flush();
      const [, indent, marker, body] = listMatch;
      const hardBreak = /\\\s*$/.test(body);
      const cleanBody = hardBreak ? body.replace(/\\\s*$/, "").trimEnd() : body;
      pending = {
        initialIndent: `${indent}${marker} `,
        subsequentIndent: `${indent}  `,
        parts: [cleanBody],
        trailingBackslash: hardBreak,
      };
      if (hardBreak) flush();
      continue;
    }

    // 10. Normal prose line (or continuation line of an open paragraph / list item)
    const leadingWs = /^(\s*)/.exec(line)![1];
    const hardBreak = /\\\s*$/.test(trimmed);
    const cleanText = hardBreak ? trimmed.replace(/\\\s*$/, "").trimEnd() : trimmed;

    if (pending) {
      // Join into the active paragraph or list item
      pending.parts.push(cleanText);
      if (hardBreak) {
        pending.trailingBackslash = true;
        flush();
      }
    } else {
      pending = {
        initialIndent: leadingWs,
        subsequentIndent: leadingWs,
        parts: [cleanText],
        trailingBackslash: hardBreak,
      };
      if (hardBreak) flush();
    }
  }

  flush();
  return out.join("\n") + (hasTrailingNewline ? "\n" : "");
}
