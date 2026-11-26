import type { DocumentMeta, FileCategory } from "./types";

/**
 * Extract the `#set document(...)` argument block using balanced parentheses,
 * respecting strings and comments.
 */
export function findDocumentSetBlock(source: string): { start: number; end: number; inner: string } | null {
  const match = /#set\s+document\s*\(/.exec(source);
  if (!match) return null;
  const openIdx = match.index + match[0].length - 1;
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
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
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
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return {
          start: match.index,
          end: i + 1,
          inner: source.slice(openIdx + 1, i),
        };
      }
    }
  }
  return null;
}

function unescapeTypstString(raw: string): string {
  return raw.replace(/\\(["\\nrt])/g, (_, c: string) => {
    if (c === "n") return "\n";
    if (c === "r") return "\r";
    if (c === "t") return "\t";
    return c;
  });
}

function extractStringOrContentField(inner: string, field: string): string | null {
  // Match top-level `field: "..."` or `field: [...]`
  const strRegex = new RegExp(`(?:^|[,\\n\\s])${field}\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
  const strMatch = strRegex.exec(inner);
  if (strMatch) {
    return unescapeTypstString(strMatch[1]).replace(/\s+/g, " ").trim();
  }
  const contentRegex = new RegExp(`(?:^|[,\\n\\s])${field}\\s*:\\s*\\[([\\s\\S]*?)\\]`);
  const contentMatch = contentRegex.exec(inner);
  if (contentMatch) {
    return contentMatch[1].replace(/\s+/g, " ").trim();
  }
  return null;
}

export function parseTypstDocumentMeta(source: string): DocumentMeta {
  const block = findDocumentSetBlock(source);
  if (!block) {
    return {
      title: null,
      description: null,
      date: null,
      kind: null,
      draft: false,
      output: null,
    };
  }
  const inner = block.inner;

  const title = extractStringOrContentField(inner, "title");
  const description = extractStringOrContentField(inner, "description");
  const kind = extractStringOrContentField(inner, "kind");
  const output = extractStringOrContentField(inner, "output");

  const draftMatch = /(?:^|[,\n\s])draft\s*:\s*(true|false)/.exec(inner);
  const draft = draftMatch ? draftMatch[1] === "true" : false;

  let date: string | null = null;
  const dateMatch =
    /(?:^|[,\n\s])date\s*:\s*datetime\s*\(\s*year\s*:\s*(\d+)\s*,\s*month\s*:\s*(\d+)\s*,\s*day\s*:\s*(\d+)\s*,?\s*\)/.exec(
      inner
    );
  if (dateMatch) {
    const y = dateMatch[1];
    const m = dateMatch[2].padStart(2, "0");
    const d = dateMatch[3].padStart(2, "0");
    date = `${y}-${m}-${d}`;
  }

  return { title, description, date, kind, draft, output };
}

export function classifyBlogFile(relPath: string): {
  category: FileCategory;
  slug: string;
  previewUrl: string | null;
} {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "");

  if (norm === "content/main.typ") {
    return { category: "home", slug: "home", previewUrl: "/" };
  }
  if (norm.startsWith("content/") && norm.endsWith("/main.typ")) {
    const slug = norm.slice("content/".length, -"/main.typ".length);
    return { category: "section", slug, previewUrl: `/${slug}/` };
  }
  if (norm.startsWith("content/") && norm.endsWith(".typ")) {
    const slug = norm.slice("content/".length, -".typ".length);
    return { category: "post", slug, previewUrl: `/${slug}/` };
  }
  if (norm.startsWith("templates/")) {
    return { category: "template", slug: norm, previewUrl: null };
  }
  if (norm.startsWith("sass/")) {
    return { category: "style", slug: norm, previewUrl: null };
  }
  return { category: "script", slug: norm, previewUrl: null };
}

/**
 * Rough prose word count for a Typst document (strips code/set/import/comments/fences).
 */
export function countTypstProseWords(source: string): number {
  let text = source;
  // Remove fenced code blocks
  text = text.replace(/```[\s\S]*?```/g, " ");
  // Remove #set document(...)
  const docBlock = findDocumentSetBlock(text);
  if (docBlock) {
    text = text.slice(0, docBlock.start) + " " + text.slice(docBlock.end);
  }
  // Remove comments
  text = text.replace(/\/\/[^\n]*/g, " ");
  text = text.replace(/\/\*[\s\S]*?\*\//g, " ");
  // Remove #import / #show / #let lines and #image(...) calls
  text = text.replace(/^#(import|show|set|let)\b.*$/gm, " ");
  text = text.replace(/#image\([^)]*\)/g, " ");
  // Replace #link("url")[text] with text
  text = text.replace(/#link\([^)]*\)\[([^\]]*)\]/g, "$1");
  // Remove inline math and headings labels
  text = text.replace(/\$[^$]*\$/g, " ");
  text = text.replace(/<[a-z0-9-]+>/gi, " ");
  // Remove remaining #identifiers
  text = text.replace(/#[a-zA-Z0-9._-]+/g, " ");

  const words = text.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g);
  return words ? words.length : 0;
}

/**
 * Update the `draft` flag inside `#set document(...)` in place.
 */
export function setTypstDraftFlag(source: string, draft: boolean): string {
  const block = findDocumentSetBlock(source);
  if (!block) return source;
  const { start, end, inner } = block;
  const fullBlock = source.slice(start, end);
  if (/(?:^|[,\n\s])draft\s*:\s*(true|false)/.test(inner)) {
    const updatedBlock = fullBlock.replace(
      /((?:^|[,\n\s])draft\s*:\s*)(true|false)/,
      `$1${draft ? "true" : "false"}`
    );
    return source.slice(0, start) + updatedBlock + source.slice(end);
  }
  // Insert `  draft: true,\n` right before the closing `)`
  const closeIdx = fullBlock.lastIndexOf(")");
  const beforeClose = fullBlock.slice(0, closeIdx);
  const needsComma = beforeClose.trimEnd().endsWith(",") || beforeClose.trimEnd().endsWith("(") ? "" : ",";
  const insertion = `${needsComma}\n  draft: ${draft ? "true" : "false"},\n`;
  const updatedBlock = beforeClose.trimEnd() + insertion + fullBlock.slice(closeIdx);
  return source.slice(0, start) + updatedBlock + source.slice(end);
}

/**
 * Create boilerplate content for a new post or section matching the blog's exact conventions.
 */
export function createPostTemplate(opts: {
  title: string;
  kind: "post" | "section";
  description?: string;
  draft?: boolean;
  date?: Date;
}): string {
  const d = opts.date ?? new Date();
  const escapedTitle = opts.title.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const escapedDesc = (opts.description ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const lines = [
    '#import "/templates/page.typ": *',
    "",
    "#set document(",
    `  title: "${escapedTitle}",`,
  ];
  if (escapedDesc) {
    lines.push(`  description: "${escapedDesc}",`);
  }
  if (opts.kind === "post") {
    lines.push(
      `  date: datetime(year: ${d.getFullYear()}, month: ${d.getMonth() + 1}, day: ${d.getDate()}),`
    );
  }
  lines.push(`  kind: "${opts.kind}",`);
  if (opts.draft !== false) {
    lines.push("  draft: true,");
  }
  lines.push(")");
  lines.push("#show: page-template");
  lines.push("");
  lines.push("// Write your post here.");
  lines.push("");
  return lines.join("\n");
}
