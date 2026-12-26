import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  CreateReviewItemInput,
  DocumentReviewFile,
  DocumentReviewsResponse,
  DocumentReviewsSummary,
  ResolvedReviewItem,
  ReviewAnchor,
  ReviewItem,
  ReviewItemKind,
  ReviewItemStatus,
  ReviewReply,
  ReviewSeverity,
} from "../shared/types";
import { resolveReviewItems } from "../shared/reviewAnchor";
import { resolveBlogPath } from "./blog";
import type { InternalConfig } from "./config";

export const REVIEWS_DIR_REL = ".betwix/reviews";

export function normalizeDocPath(documentPath: string): string {
  return documentPath.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function getReviewFileRelPath(documentPath: string): string {
  const norm = normalizeDocPath(documentPath);
  if (!norm || norm.split("/").includes("..")) {
    throw new Error(`Invalid document path: ${documentPath}`);
  }
  return `${REVIEWS_DIR_REL}/${norm}.json`;
}

export function docPathFromReviewRelPath(reviewRelPath: string): string | null {
  const norm = reviewRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const prefix = `${REVIEWS_DIR_REL}/`;
  if (!norm.startsWith(prefix) || !norm.endsWith(".json")) return null;
  const docPath = norm.slice(prefix.length, -".json".length);
  return docPath || null;
}

function makeStableFallbackId(raw: Record<string, unknown>, idx: number): string {
  const anchor = raw.anchor as Record<string, unknown> | undefined;
  const quote = typeof anchor?.quote === "string" ? anchor.quote : typeof raw.quote === "string" ? raw.quote : "";
  const seed = JSON.stringify([
    idx,
    raw.kind ?? "",
    quote,
    raw.replacement ?? "",
    raw.title ?? "",
    raw.comment ?? "",
  ]);
  const hash = crypto.createHash("sha1").update(seed).digest("hex").slice(0, 10);
  return `rev_${hash}`;
}

function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

function normalizeSeverity(val: unknown): ReviewSeverity {
  if (typeof val !== "string") return "normal";
  const lower = val.trim().toLowerCase();
  if (lower === "high" || lower === "critical" || lower === "error" || lower === "important") {
    return "high";
  }
  if (lower === "low" || lower === "minor" || lower === "nit" || lower === "nitpick" || lower === "info") {
    return "low";
  }
  return "normal";
}

function normalizeStatus(val: unknown): ReviewItemStatus {
  if (val === "open" || val === "accepted" || val === "rejected" || val === "resolved") {
    return val;
  }
  return "open";
}

function normalizeAnchor(raw: Record<string, unknown>): ReviewAnchor | null {
  const src =
    raw.anchor && typeof raw.anchor === "object"
      ? (raw.anchor as Record<string, unknown>)
      : typeof raw.quote === "string"
        ? raw
        : null;
  if (!src) return null;
  if (typeof src.quote !== "string" || src.quote.length === 0) return null;

  const anchor: ReviewAnchor = { quote: src.quote };
  if (typeof src.before === "string" && src.before.length > 0) {
    anchor.before = src.before;
  }
  if (typeof src.after === "string" && src.after.length > 0) {
    anchor.after = src.after;
  }
  const lineHintRaw = src.lineHint ?? src.line;
  if (typeof lineHintRaw === "number" && Number.isFinite(lineHintRaw) && lineHintRaw > 0) {
    anchor.lineHint = Math.floor(lineHintRaw);
  }
  return anchor;
}

function normalizeReplies(rawReplies: unknown, fallbackIso: string): ReviewReply[] {
  if (!Array.isArray(rawReplies)) return [];
  const out: ReviewReply[] = [];
  for (let i = 0; i < rawReplies.length; i++) {
    const r = rawReplies[i];
    if (!r || typeof r !== "object") continue;
    const obj = r as Record<string, unknown>;
    const text = typeof obj.text === "string" ? obj.text.trim() : "";
    if (!text) continue;
    const author =
      typeof obj.author === "string" && obj.author.trim() ? obj.author.trim() : "Agent";
    const createdAt =
      typeof obj.createdAt === "string" && obj.createdAt.trim()
        ? obj.createdAt.trim()
        : fallbackIso;
    const id =
      typeof obj.id === "string" && obj.id.trim()
        ? obj.id.trim()
        : `rep_${crypto
            .createHash("sha1")
            .update(`${i}:${author}:${text}`)
            .digest("hex")
            .slice(0, 8)}`;
    out.push({ id, author, text, createdAt });
  }
  return out;
}

function normalizeItem(
  rawInput: unknown,
  idx: number,
  fallbackIso: string,
  generateFreshId = false
): ReviewItem | null {
  if (!rawInput || typeof rawInput !== "object") return null;
  const raw = rawInput as Record<string, unknown>;

  const kind: ReviewItemKind =
    raw.kind === "suggestion" ||
    (raw.kind === undefined && typeof raw.replacement === "string")
      ? "suggestion"
      : "comment";

  const anchor = normalizeAnchor(raw);
  const comment = typeof raw.comment === "string" ? raw.comment : "";
  const title =
    typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : undefined;
  const author =
    typeof raw.author === "string" && raw.author.trim() ? raw.author.trim() : "Agent";
  const category =
    typeof raw.category === "string" && raw.category.trim()
      ? raw.category.trim().toLowerCase()
      : undefined;
  const severity = normalizeSeverity(raw.severity);
  const status = normalizeStatus(raw.status);
  const id =
    typeof raw.id === "string" && raw.id.trim()
      ? raw.id.trim()
      : generateFreshId
        ? generateId("rev")
        : makeStableFallbackId(raw, idx);

  const createdAt =
    typeof raw.createdAt === "string" && raw.createdAt.trim()
      ? raw.createdAt.trim()
      : fallbackIso;

  const item: ReviewItem = {
    id,
    kind,
    status,
    author,
    ...(title ? { title } : {}),
    comment,
    ...(category ? { category } : {}),
    severity,
    anchor,
    createdAt,
    ...(typeof raw.updatedAt === "string" && raw.updatedAt.trim()
      ? { updatedAt: raw.updatedAt.trim() }
      : {}),
    ...(typeof raw.resolvedAt === "string" && raw.resolvedAt.trim()
      ? { resolvedAt: raw.resolvedAt.trim() }
      : {}),
    ...(typeof raw.appliedReplacement === "string"
      ? { appliedReplacement: raw.appliedReplacement }
      : {}),
    replies: normalizeReplies(raw.replies, createdAt),
  };

  if (kind === "suggestion") {
    const replacement = typeof raw.replacement === "string" ? raw.replacement : "";
    item.replacement = replacement;
    if (Array.isArray(raw.alternatives)) {
      const alts = Array.from(
        new Set(
          raw.alternatives
            .filter((v): v is string => typeof v === "string")
            .filter((v) => v !== replacement)
        )
      );
      if (alts.length > 0) {
        item.alternatives = alts;
      }
    }
  }

  return item;
}

function readRawReviewItems(cfg: InternalConfig, documentPath: string): ReviewItem[] {
  const norm = normalizeDocPath(documentPath);
  // Ensure documentPath is inside blogRoot
  resolveBlogPath(cfg, norm);
  const reviewRel = getReviewFileRelPath(norm);
  const reviewAbs = resolveBlogPath(cfg, reviewRel);
  if (!fs.existsSync(reviewAbs) || !fs.statSync(reviewAbs).isFile()) {
    return [];
  }

  const stat = fs.statSync(reviewAbs);
  const fallbackIso = new Date(stat.mtimeMs).toISOString();
  const text = fs.readFileSync(reviewAbs, "utf8").trim();
  if (!text) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }

  const rawList: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
      ? (parsed as { items: unknown[] }).items
      : [];

  const items: ReviewItem[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawList.length; i++) {
    const normItem = normalizeItem(rawList[i], i, fallbackIso, false);
    if (!normItem) continue;
    let uniqueId = normItem.id;
    let suffix = 2;
    while (seenIds.has(uniqueId)) {
      uniqueId = `${normItem.id}_${suffix++}`;
    }
    normItem.id = uniqueId;
    seenIds.add(uniqueId);
    items.push(normItem);
  }

  return items;
}

function cleanupEmptyReviewDirs(cfg: InternalConfig, startDir: string): void {
  const reviewsRoot = resolveBlogPath(cfg, REVIEWS_DIR_REL);
  let cur = startDir;
  while (cur.startsWith(reviewsRoot) && cur !== reviewsRoot) {
    try {
      if (fs.readdirSync(cur).length === 0) {
        fs.rmdirSync(cur);
        cur = path.dirname(cur);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

function writeReviewItems(
  cfg: InternalConfig,
  documentPath: string,
  items: ReviewItem[]
): string {
  const norm = normalizeDocPath(documentPath);
  resolveBlogPath(cfg, norm);
  const reviewRel = getReviewFileRelPath(norm);
  const reviewAbs = resolveBlogPath(cfg, reviewRel);

  if (items.length === 0) {
    if (fs.existsSync(reviewAbs)) {
      fs.unlinkSync(reviewAbs);
      cleanupEmptyReviewDirs(cfg, path.dirname(reviewAbs));
    }
    return reviewRel;
  }

  const payload: DocumentReviewFile = {
    version: 1,
    documentPath: norm,
    items,
  };
  fs.mkdirSync(path.dirname(reviewAbs), { recursive: true });
  fs.writeFileSync(reviewAbs, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return reviewRel;
}

function readDocumentTextOrEmpty(cfg: InternalConfig, documentPath: string): string {
  const abs = resolveBlogPath(cfg, normalizeDocPath(documentPath));
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return "";
  }
  return fs.readFileSync(abs, "utf8");
}

export function getDocumentReviews(
  cfg: InternalConfig,
  documentPath: string,
  overrideDocText?: string
): DocumentReviewsResponse {
  const norm = normalizeDocPath(documentPath);
  const reviewFilePath = getReviewFileRelPath(norm);
  const rawItems = readRawReviewItems(cfg, norm);
  const docText =
    typeof overrideDocText === "string"
      ? overrideDocText
      : readDocumentTextOrEmpty(cfg, norm);
  const items = resolveReviewItems(docText, rawItems);
  return {
    documentPath: norm,
    reviewFilePath,
    items,
  };
}

function walkReviewFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkReviewFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      out.push(full);
    }
  }
}

export function listReviewSummaries(cfg: InternalConfig): DocumentReviewsSummary[] {
  const root = path.resolve(cfg.blogRoot);
  const reviewsRoot = path.join(root, REVIEWS_DIR_REL);
  if (!fs.existsSync(reviewsRoot)) return [];

  const jsonFiles: string[] = [];
  walkReviewFiles(reviewsRoot, jsonFiles);

  const summaries: DocumentReviewsSummary[] = [];
  for (const abs of jsonFiles) {
    const rel = path.relative(root, abs).replace(/\\/g, "/");
    const docPath = docPathFromReviewRelPath(rel);
    if (!docPath) continue;
    const items = readRawReviewItems(cfg, docPath);
    if (items.length === 0) continue;

    let open = 0;
    let suggestions = 0;
    let comments = 0;
    let high = 0;
    let resolved = 0;

    for (const it of items) {
      if (it.status === "open") {
        open++;
        if (it.kind === "suggestion") suggestions++;
        else comments++;
        if (it.severity === "high") high++;
      } else {
        resolved++;
      }
    }

    summaries.push({
      documentPath: docPath,
      open,
      suggestions,
      comments,
      high,
      resolved,
    });
  }

  summaries.sort((a, b) => a.documentPath.localeCompare(b.documentPath));
  return summaries;
}

export function addReviewItems(
  cfg: InternalConfig,
  documentPath: string,
  inputs: CreateReviewItemInput[]
): {
  documentPath: string;
  reviewFilePath: string;
  created: ResolvedReviewItem[];
  outdatedIds: string[];
  items: ResolvedReviewItem[];
} {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error("At least one review item is required");
  }
  const norm = normalizeDocPath(documentPath);
  const absDoc = resolveBlogPath(cfg, norm);
  if (!fs.existsSync(absDoc) || !fs.statSync(absDoc).isFile()) {
    throw new Error(`Document not found: ${norm}`);
  }

  const existing = readRawReviewItems(cfg, norm);
  const usedIds = new Set(existing.map((i) => i.id));
  const nowIso = new Date().toISOString();
  const createdRaw: ReviewItem[] = [];

  for (let idx = 0; idx < inputs.length; idx++) {
    const raw = inputs[idx];
    const item = normalizeItem(raw, existing.length + idx, nowIso, true);
    if (!item) {
      throw new Error(`Invalid review item at index ${idx}`);
    }
    if (item.kind === "suggestion" && (!item.anchor || !item.anchor.quote)) {
      throw new Error(`Suggestion at index ${idx} must include anchor.quote`);
    }
    if (item.kind === "comment" && !item.comment.trim() && !item.title?.trim()) {
      throw new Error(`Comment at index ${idx} must include comment text`);
    }
    while (usedIds.has(item.id)) {
      item.id = generateId("rev");
    }
    usedIds.add(item.id);
    existing.push(item);
    createdRaw.push(item);
  }

  const reviewFilePath = writeReviewItems(cfg, norm, existing);
  const docText = fs.readFileSync(absDoc, "utf8");
  const resolvedAll = resolveReviewItems(docText, existing);
  const createdIds = new Set(createdRaw.map((c) => c.id));
  const created = resolvedAll.filter((i) => createdIds.has(i.id));
  const outdatedIds = created.filter((i) => i.outdated).map((i) => i.id);

  return {
    documentPath: norm,
    reviewFilePath,
    created,
    outdatedIds,
    items: resolvedAll,
  };
}

export function updateReviewItem(
  cfg: InternalConfig,
  documentPath: string,
  id: string,
  patch: {
    status?: ReviewItemStatus;
    comment?: string;
    title?: string;
    category?: string;
    severity?: ReviewSeverity;
    replacement?: string;
    alternatives?: string[];
    anchor?: ReviewAnchor | null;
    appliedReplacement?: string;
  }
): DocumentReviewsResponse {
  const norm = normalizeDocPath(documentPath);
  const items = readRawReviewItems(cfg, norm);
  const idx = items.findIndex((i) => i.id === id);
  if (idx === -1) {
    throw new Error(`Review item not found: ${id}`);
  }

  const nowIso = new Date().toISOString();
  const cur = items[idx];
  const next: ReviewItem = { ...cur, updatedAt: nowIso };

  if (patch.status !== undefined) {
    next.status = normalizeStatus(patch.status);
    if (next.status === "open") {
      delete next.resolvedAt;
    } else if (!next.resolvedAt) {
      next.resolvedAt = nowIso;
    }
  }
  if (patch.comment !== undefined) next.comment = patch.comment;
  if (patch.title !== undefined) {
    if (patch.title.trim()) next.title = patch.title.trim();
    else delete next.title;
  }
  if (patch.category !== undefined) {
    if (patch.category.trim()) next.category = patch.category.trim().toLowerCase();
    else delete next.category;
  }
  if (patch.severity !== undefined) {
    next.severity = normalizeSeverity(patch.severity);
  }
  if (patch.replacement !== undefined && next.kind === "suggestion") {
    next.replacement = patch.replacement;
  }
  if (patch.alternatives !== undefined && next.kind === "suggestion") {
    const clean = Array.from(
      new Set(patch.alternatives.filter((v) => v !== next.replacement))
    );
    if (clean.length > 0) next.alternatives = clean;
    else delete next.alternatives;
  }
  if (patch.anchor !== undefined) {
    next.anchor = patch.anchor;
  }
  if (patch.appliedReplacement !== undefined) {
    next.appliedReplacement = patch.appliedReplacement;
  }

  items[idx] = next;
  const reviewFilePath = writeReviewItems(cfg, norm, items);
  const docText = readDocumentTextOrEmpty(cfg, norm);
  return {
    documentPath: norm,
    reviewFilePath,
    items: resolveReviewItems(docText, items),
  };
}

export function addReviewReply(
  cfg: InternalConfig,
  documentPath: string,
  id: string,
  reply: { author?: string; text: string }
): DocumentReviewsResponse {
  const text = reply.text.trim();
  if (!text) {
    throw new Error("Reply text cannot be empty");
  }
  const norm = normalizeDocPath(documentPath);
  const items = readRawReviewItems(cfg, norm);
  const idx = items.findIndex((i) => i.id === id);
  if (idx === -1) {
    throw new Error(`Review item not found: ${id}`);
  }

  const nowIso = new Date().toISOString();
  const nextReply: ReviewReply = {
    id: generateId("rep"),
    author: reply.author?.trim() || "Liam",
    text,
    createdAt: nowIso,
  };
  items[idx] = {
    ...items[idx],
    updatedAt: nowIso,
    replies: [...items[idx].replies, nextReply],
  };

  const reviewFilePath = writeReviewItems(cfg, norm, items);
  const docText = readDocumentTextOrEmpty(cfg, norm);
  return {
    documentPath: norm,
    reviewFilePath,
    items: resolveReviewItems(docText, items),
  };
}

export function deleteReviewItem(
  cfg: InternalConfig,
  documentPath: string,
  id: string
): DocumentReviewsResponse {
  const norm = normalizeDocPath(documentPath);
  const items = readRawReviewItems(cfg, norm);
  const filtered = items.filter((i) => i.id !== id);
  const reviewFilePath = writeReviewItems(cfg, norm, filtered);
  const docText = readDocumentTextOrEmpty(cfg, norm);
  return {
    documentPath: norm,
    reviewFilePath,
    items: resolveReviewItems(docText, filtered),
  };
}

export function clearResolvedReviews(
  cfg: InternalConfig,
  documentPath: string
): DocumentReviewsResponse {
  const norm = normalizeDocPath(documentPath);
  const items = readRawReviewItems(cfg, norm);
  const openOnly = items.filter((i) => i.status === "open");
  const reviewFilePath = writeReviewItems(cfg, norm, openOnly);
  const docText = readDocumentTextOrEmpty(cfg, norm);
  return {
    documentPath: norm,
    reviewFilePath,
    items: resolveReviewItems(docText, openOnly),
  };
}
