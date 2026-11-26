import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BlogDocument, BlogFileSummary } from "../shared/types";
import {
  classifyBlogFile,
  countTypstProseWords,
  createPostTemplate,
  parseTypstDocumentMeta,
} from "../shared/typstMeta";
import type { InternalConfig } from "./config";

const ALLOWED_EXTENSIONS = new Set([".typ", ".scss", ".sass", ".css", ".ts", ".js", ".json", ".py"]);

const IMAGE_MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
};

const ALLOWED_IMAGE_EXTS = new Set(Object.values(IMAGE_MIME_TO_EXT));

export interface SavedImageResult {
  localPath: string; // e.g. "assets/collections/paste-20261126-145500.png"
  typstPath: string; // e.g. "/assets/collections/paste-20261126-145500.png"
  typstSnippet: string; // e.g. '#image("/assets/collections/paste-20261126-145500.png", alt: "")'
  filename: string;
  size: number;
  contentType: string;
}

export function saveLocalImageAsset(
  cfg: InternalConfig,
  opts: {
    postSlug: string;
    bytes: Uint8Array;
    originalName?: string;
    contentType?: string;
  }
): SavedImageResult {
  const slug = opts.postSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug || slug.includes("..")) {
    throw new Error(`Invalid post slug: "${opts.postSlug}"`);
  }

  const mime = (opts.contentType ?? "").toLowerCase().split(";")[0].trim();
  const rawName = (opts.originalName ?? "").trim();
  const origExt = rawName ? path.extname(rawName).toLowerCase() : "";

  let ext = IMAGE_MIME_TO_EXT[mime] ?? "";
  if (!ext && ALLOWED_IMAGE_EXTS.has(origExt)) {
    ext = origExt === ".jpeg" ? ".jpg" : origExt;
  }
  if (!ext) {
    throw new Error(`Unsupported image type: "${mime || origExt || "unknown"}"`);
  }

  const baseRaw = rawName ? path.basename(rawName, path.extname(rawName)) : "";
  const isGenericPasteName =
    !baseRaw || /^(?:image|blob|clipboard|pasted[-_ ]?image)$/i.test(baseRaw);

  let stem: string;
  if (isGenericPasteName) {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
      `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    stem = `paste-${stamp}`;
  } else {
    stem =
      baseRaw
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "image";
  }

  const assetDirRel = `assets/${slug}`;
  const assetDirAbs = resolveBlogPath(cfg, assetDirRel);
  fs.mkdirSync(assetDirAbs, { recursive: true });

  // Avoid clobbering existing files
  let filename = `${stem}${ext}`;
  let counter = 2;
  while (fs.existsSync(path.join(assetDirAbs, filename))) {
    filename = `${stem}-${counter}${ext}`;
    counter++;
  }

  const absTarget = path.join(assetDirAbs, filename);
  fs.writeFileSync(absTarget, opts.bytes);

  const localPath = `${assetDirRel}/${filename}`;
  const typstPath = `/${localPath}`;
  const typstSnippet = `#image("${typstPath}", alt: "")`;

  return {
    localPath,
    typstPath,
    typstSnippet,
    filename,
    size: opts.bytes.byteLength,
    contentType: mime || `image/${ext.slice(1)}`,
  };
}

export function deleteLocalImageAsset(
  cfg: InternalConfig,
  localPath: string
): { deleted: boolean; localPath: string } {
  const norm = localPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm.startsWith("assets/")) {
    throw new Error(`Refusing to delete path outside assets/: "${localPath}"`);
  }
  const ext = path.extname(norm).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(ext) && ext !== ".jpeg") {
    throw new Error(`Refusing to delete non-image file: "${localPath}"`);
  }
  const abs = resolveBlogPath(cfg, norm);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return { deleted: false, localPath: norm };
  }
  fs.unlinkSync(abs);

  // If the post's asset folder is now completely empty, remove it cleanly
  const parentDir = path.dirname(abs);
  const assetsRoot = resolveBlogPath(cfg, "assets");
  if (parentDir !== assetsRoot && parentDir.startsWith(assetsRoot + path.sep)) {
    try {
      if (fs.readdirSync(parentDir).length === 0) {
        fs.rmdirSync(parentDir);
      }
    } catch {
      // ignore if non-empty or busy
    }
  }
  return { deleted: true, localPath: norm };
}

export function restoreLocalImageAsset(
  cfg: InternalConfig,
  localPath: string,
  bytes: Uint8Array
): { restored: boolean; localPath: string } {
  const norm = localPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm.startsWith("assets/")) {
    throw new Error(`Refusing to restore path outside assets/: "${localPath}"`);
  }
  const ext = path.extname(norm).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(ext) && ext !== ".jpeg") {
    throw new Error(`Refusing to restore non-image file: "${localPath}"`);
  }
  const abs = resolveBlogPath(cfg, norm);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, bytes);
  return { restored: true, localPath: norm };
}

export function resolveBlogPath(cfg: InternalConfig, relPath: string): string {
  const cleaned = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.split("/").includes("..")) {
    throw new Error(`Invalid path: ${relPath}`);
  }
  const abs = path.resolve(cfg.blogRoot, cleaned);
  const root = path.resolve(cfg.blogRoot);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error(`Path escapes blog root: ${relPath}`);
  }
  return abs;
}

function walkDir(dir: string, root: string, filter: (rel: string) => boolean, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      walkDir(full, root, filter, out);
    } else if (entry.isFile() && filter(rel)) {
      out.push(rel);
    }
  }
}

export function listBlogFiles(cfg: InternalConfig): BlogFileSummary[] {
  const relPaths: string[] = [];
  const root = path.resolve(cfg.blogRoot);

  walkDir(path.join(root, "content"), root, (r) => r.endsWith(".typ"), relPaths);
  walkDir(path.join(root, "templates"), root, (r) => r.endsWith(".typ"), relPaths);
  walkDir(
    path.join(root, "sass"),
    root,
    (r) => r.endsWith(".scss") || r.endsWith(".sass") || r.endsWith(".css"),
    relPaths
  );
  walkDir(
    path.join(root, "scripts"),
    root,
    (r) => r.endsWith(".ts") || r.endsWith(".js") || r.endsWith(".py"),
    relPaths
  );

  const items: BlogFileSummary[] = [];
  for (const rel of relPaths) {
    const abs = path.join(root, rel);
    const stat = fs.statSync(abs);
    const content = fs.readFileSync(abs, "utf8");
    const { category, slug, previewUrl } = classifyBlogFile(rel);
    const isTypstContent = rel.startsWith("content/") && rel.endsWith(".typ");
    const meta = isTypstContent
      ? parseTypstDocumentMeta(content)
      : { title: null, description: null, date: null, kind: null, draft: false, output: null };
    const effectivePreview = meta.output
      ? "/" + meta.output.replace(/\/?index\.html$/, "/").replace(/^\/+/, "")
      : previewUrl;

    items.push({
      path: rel,
      slug,
      name: path.basename(rel),
      category,
      meta,
      previewUrl: effectivePreview,
      wordCount: isTypstContent ? countTypstProseWords(content) : 0,
      mtimeMs: stat.mtimeMs,
    });
  }

  // Sort: home first, then posts newest-first (drafts at top or by date), then sections, templates, styles, scripts
  const categoryOrder: Record<string, number> = {
    home: 0,
    post: 1,
    section: 2,
    template: 3,
    style: 4,
    script: 5,
  };
  items.sort((a, b) => {
    const ca = categoryOrder[a.category] ?? 9;
    const cb = categoryOrder[b.category] ?? 9;
    if (ca !== cb) return ca - cb;
    if (a.category === "post" && b.category === "post") {
      if (a.meta.draft !== b.meta.draft) return a.meta.draft ? -1 : 1;
      const da = a.meta.date ?? "0000-00-00";
      const db = b.meta.date ?? "0000-00-00";
      if (da !== db) return db.localeCompare(da);
    }
    return a.path.localeCompare(b.path);
  });

  return items;
}

export function readBlogFile(cfg: InternalConfig, relPath: string): BlogDocument {
  const abs = resolveBlogPath(cfg, relPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new Error(`File not found: ${relPath}`);
  }
  const content = fs.readFileSync(abs, "utf8");
  const stat = fs.statSync(abs);
  const { category, slug, previewUrl } = classifyBlogFile(relPath);
  const isTypstContent = relPath.startsWith("content/") && relPath.endsWith(".typ");
  const meta = isTypstContent
    ? parseTypstDocumentMeta(content)
    : { title: null, description: null, date: null, kind: null, draft: false, output: null };
  const effectivePreview = meta.output
    ? "/" + meta.output.replace(/\/?index\.html$/, "/").replace(/^\/+/, "")
    : previewUrl;

  return {
    path: relPath,
    slug,
    category,
    content,
    meta,
    previewUrl: effectivePreview,
    wordCount: isTypstContent ? countTypstProseWords(content) : 0,
    mtimeMs: stat.mtimeMs,
  };
}

export function writeBlogFile(cfg: InternalConfig, relPath: string, content: string): BlogDocument {
  const ext = path.extname(relPath).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Editing files with extension "${ext}" is not permitted`);
  }
  const abs = resolveBlogPath(cfg, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return readBlogFile(cfg, relPath);
}

export function createBlogPage(
  cfg: InternalConfig,
  opts: {
    slug: string;
    title: string;
    kind: "post" | "section";
    description?: string;
    draft?: boolean;
    createAssetDir?: boolean;
  }
): BlogDocument {
  const slug = opts.slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) {
    throw new Error("Slug must contain at least one letter or digit");
  }
  const relPath = opts.kind === "post" ? `content/${slug}.typ` : `content/${slug}/main.typ`;
  const abs = resolveBlogPath(cfg, relPath);
  if (fs.existsSync(abs)) {
    throw new Error(`Page already exists: ${relPath}`);
  }
  const content = createPostTemplate({
    title: opts.title.trim() || slug,
    kind: opts.kind,
    description: opts.description?.trim(),
    draft: opts.draft ?? true,
  });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");

  if (opts.createAssetDir) {
    const assetDir = resolveBlogPath(cfg, `assets/${slug}`);
    fs.mkdirSync(assetDir, { recursive: true });
  }
  return readBlogFile(cfg, relPath);
}

/**
 * Run the blog's `wrap-lines.py` on the given Typst content without mutating the file on disk
 * so the user gets an undoable CodeMirror edit.
 */
export async function wrapLinesWithBlogScript(
  cfg: InternalConfig,
  content: string
): Promise<string> {
  const scriptPath = path.join(cfg.blogRoot, "wrap-lines.py");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`wrap-lines.py not found at ${scriptPath}`);
  }
  const tmpFile = path.join(os.tmpdir(), `betwix-wrap-${Date.now()}-${Math.random().toString(36).slice(2)}.typ`);
  try {
    fs.writeFileSync(tmpFile, content, "utf8");
    const proc = Bun.spawn(["python3", scriptPath, tmpFile], {
      cwd: cfg.blogRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    const exit = await proc.exited;
    if (exit !== 0) {
      throw new Error(`wrap-lines.py failed (exit ${exit}): ${stderr.trim()}`);
    }
    return fs.readFileSync(tmpFile, "utf8");
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore
    }
  }
}
