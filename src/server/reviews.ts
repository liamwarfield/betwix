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

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export class MalformedReviewFileError extends HttpError {
  reviewFilePath: string;
  constructor(reviewFilePath: string, detail: string) {
    super(409, `Malformed review file "${reviewFilePath}": ${detail}`);
    this.name = "MalformedReviewFileError";
    this.reviewFilePath = reviewFilePath;
  }
}

export function normalizeDocPath(documentPath: string): string {
  return documentPath.replace(/\\/g, "/").replace(/^\/+/, "");
}

function safeResolveBlogPath(cfg: InternalConfig, relPath: string): string {
  try {
    return resolveBlogPath(cfg, relPath);
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : String(err));
  }
}

export function getReviewFileRelPath(documentPath: string): string {
  const norm = normalizeDocPath(documentPath);
  if (!norm || norm.split("/").includes("..")) {
    throw new HttpError(400, `Invalid document path: ${documentPath}`);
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

/**
 * Stable content-derived fallback ID (excludes array index so inserting an
 * earlier item in a hand-written review file doesn't scramble later IDs).
 */
function makeStableFallbackId(raw: Record<string, unknown>): string {
  const anchor = raw.anchor as Record<string, unknown> | undefined;
  const quote =
    typeof anchor?.quote === "string"
      ? anchor.quote
      : typeof raw.quote === "string"
        ? raw.quote
        : "";
  const seed = JSON.stringify([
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

function parseStrictSeverity(val: unknown): ReviewSeverity {
  if (val === "high" || val === "normal" || val === "low") return val;
  throw new HttpError(400, `Invalid severity "${String(val)}" (expected "high", "normal", or "low")`);
}

function normalizeLenientSeverity(val: unknown): ReviewSeverity {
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

function parseStrictStatus(val: unknown): ReviewItemStatus {
  if (val === "open" || val === "accepted" || val === "rejected" || val === "resolved") {
    return val;
  }
  throw new HttpError(
    400,
    `Invalid status "${String(val)}" (expected "open", "accepted", "rejected", or "resolved")`
  );
}

function normalizeLenientStatus(val: unknown): ReviewItemStatus {
  if (val === "open" || val === "accepted" || val === "rejected" || val === "resolved") {
    return val;
  }
  return "open";
}

function validateStrictAnchor(rawAnchor: unknown): ReviewAnchor | null {
  if (rawAnchor === null || rawAnchor === undefined) return null;
  if (typeof rawAnchor !== "object" || Array.isArray(rawAnchor)) {
    throw new HttpError(400, "anchor must be an object or null");
  }
  const src = rawAnchor as Record<string, unknown>;
  if (typeof src.quote !== "string" || src.quote.length === 0) {
    throw new HttpError(400, "anchor.quote must be a non-empty string");
  }
  const anchor: ReviewAnchor = { quote: src.quote };
  if (src.before !== undefined) {
    if (typeof src.before !== "string") throw new HttpError(400, "anchor.before must be a string");
    if (src.before.length > 0) anchor.before = src.before;
  }
  if (src.after !== undefined) {
    if (typeof src.after !== "string") throw new HttpError(400, "anchor.after must be a string");
    if (src.after.length > 0) anchor.after = src.after;
  }
  const lineHintRaw = src.lineHint ?? src.line;
  if (lineHintRaw !== undefined) {
    if (typeof lineHintRaw !== "number" || !Number.isFinite(lineHintRaw) || lineHintRaw <= 0) {
      throw new HttpError(400, "anchor.lineHint must be a positive number");
    }
    anchor.lineHint = Math.floor(lineHintRaw);
  }
  return anchor;
}

function normalizeLenientAnchor(raw: Record<string, unknown>): ReviewAnchor | null {
  const src =
    raw.anchor && typeof raw.anchor === "object" && !Array.isArray(raw.anchor)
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
            .update(`${author}:${text}:${createdAt}`)
            .digest("hex")
            .slice(0, 8)}`;
    out.push({ id, author, text, createdAt });
  }
  return out;
}

function normalizeItemFromDisk(rawInput: unknown, fallbackIso: string): ReviewItem | null {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
  const raw = rawInput as Record<string, unknown>;

  const rawKindStr = typeof raw.kind === "string" ? raw.kind.trim().toLowerCase() : undefined;
  const kind: ReviewItemKind =
    rawKindStr === "suggestion" ||
    (rawKindStr === undefined && typeof raw.replacement === "string")
      ? "suggestion"
      : "comment";

  const anchor = normalizeLenientAnchor(raw);
  const comment = typeof raw.comment === "string" ? raw.comment : "";
  const title =
    typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : undefined;
  const author =
    typeof raw.author === "string" && raw.author.trim() ? raw.author.trim() : "Agent";
  const category =
    typeof raw.category === "string" && raw.category.trim()
      ? raw.category.trim().toLowerCase()
      : undefined;
  const severity = normalizeLenientSeverity(raw.severity);
  const status = normalizeLenientStatus(raw.status);
  const id =
    typeof raw.id === "string" && raw.id.trim()
      ? raw.id.trim()
      : makeStableFallbackId(raw);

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
    // Preserve undefined if missing on disk so we never silently turn a malformed suggestion into a deletion
    if (typeof raw.replacement === "string") {
      item.replacement = raw.replacement;
    }
    if (Array.isArray(raw.alternatives)) {
      const alts = Array.from(
        new Set(
          raw.alternatives
            .filter((v): v is string => typeof v === "string")
            .filter((v) => v !== item.replacement)
        )
      );
      if (alts.length > 0) {
        item.alternatives = alts;
      }
    }
  }

  return item;
}

function validateStrictCreateItem(rawInput: unknown, idx: number, nowIso: string): ReviewItem {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    throw new HttpError(400, `Item at index ${idx} must be an object`);
  }
  const raw = rawInput as Record<string, unknown>;

  if (raw.kind !== "comment" && raw.kind !== "suggestion") {
    throw new HttpError(
      400,
      `Item at index ${idx} has invalid kind "${String(raw.kind)}" (expected "comment" or "suggestion")`
    );
  }
  const kind: ReviewItemKind = raw.kind;

  if (raw.comment !== undefined && typeof raw.comment !== "string") {
    throw new HttpError(400, `Item at index ${idx}: comment must be a string`);
  }
  const comment = typeof raw.comment === "string" ? raw.comment : "";

  if (raw.title !== undefined && raw.title !== null && typeof raw.title !== "string") {
    throw new HttpError(400, `Item at index ${idx}: title must be a string`);
  }
  const title =
    typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : undefined;

  if (raw.author !== undefined && typeof raw.author !== "string") {
    throw new HttpError(400, `Item at index ${idx}: author must be a string`);
  }
  const author =
    typeof raw.author === "string" && raw.author.trim() ? raw.author.trim() : "Agent";

  if (raw.category !== undefined && raw.category !== null && typeof raw.category !== "string") {
    throw new HttpError(400, `Item at index ${idx}: category must be a string`);
  }
  const category =
    typeof raw.category === "string" && raw.category.trim()
      ? raw.category.trim().toLowerCase()
      : undefined;

  const severity: ReviewSeverity =
    raw.severity === undefined ? "normal" : parseStrictSeverity(raw.severity);

  const anchor = validateStrictAnchor(raw.anchor);

  if (kind === "suggestion") {
    if (!anchor) {
      throw new HttpError(400, `Suggestion at index ${idx} must include anchor.quote`);
    }
    if (typeof raw.replacement !== "string") {
      throw new HttpError(
        400,
        `Suggestion at index ${idx} must include a string "replacement" (use "" for deletion)`
      );
    }
  } else if (!comment.trim() && !title) {
    throw new HttpError(400, `Comment at index ${idx} must include non-empty comment text or title`);
  }

  let alternatives: string[] | undefined;
  if (raw.alternatives !== undefined) {
    if (!Array.isArray(raw.alternatives) || !raw.alternatives.every((v) => typeof v === "string")) {
      throw new HttpError(400, `Item at index ${idx}: alternatives must be an array of strings`);
    }
    if (kind === "suggestion") {
      const clean = Array.from(
        new Set((raw.alternatives as string[]).filter((v) => v !== raw.replacement))
      );
      if (clean.length > 0) alternatives = clean;
    }
  }

  const id =
    typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : generateId("rev");

  const item: ReviewItem = {
    id,
    kind,
    status: "open",
    author,
    ...(title ? { title } : {}),
    comment,
    ...(category ? { category } : {}),
    severity,
    anchor,
    createdAt: nowIso,
    replies: [],
  };

  if (kind === "suggestion") {
    item.replacement = raw.replacement as string;
    if (alternatives) item.alternatives = alternatives;
  }

  return item;
}

function readRawReviewItems(cfg: InternalConfig, documentPath: string): ReviewItem[] {
  const norm = normalizeDocPath(documentPath);
  safeResolveBlogPath(cfg, norm);
  const reviewRel = getReviewFileRelPath(norm);
  const reviewAbs = safeResolveBlogPath(cfg, reviewRel);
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
  } catch (err) {
    throw new MalformedReviewFileError(
      reviewRel,
      err instanceof Error ? err.message : "Invalid JSON"
    );
  }

  let rawList: unknown[];
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { items?: unknown }).items)
  ) {
    rawList = (parsed as { items: unknown[] }).items;
  } else {
    throw new MalformedReviewFileError(
      reviewRel,
      'Expected a JSON array or an object with an "items" array'
    );
  }

  const items: ReviewItem[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawList.length; i++) {
    const normItem = normalizeItemFromDisk(rawList[i], fallbackIso);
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
  const reviewsRoot = safeResolveBlogPath(cfg, REVIEWS_DIR_REL);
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
  safeResolveBlogPath(cfg, norm);
  const reviewRel = getReviewFileRelPath(norm);
  const reviewAbs = safeResolveBlogPath(cfg, reviewRel);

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
  const dir = path.dirname(reviewAbs);
  fs.mkdirSync(dir, { recursive: true });
  // Atomic temp-file write + rename prevents partial reads by agents or the watcher
  const tmpPath = path.join(
    dir,
    `.${path.basename(reviewAbs)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, reviewAbs);
  return reviewRel;
}

function readDocumentTextOrEmpty(cfg: InternalConfig, documentPath: string): string {
  const abs = safeResolveBlogPath(cfg, normalizeDocPath(documentPath));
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
  let rawItems: ReviewItem[];
  try {
    rawItems = readRawReviewItems(cfg, norm);
  } catch (err) {
    if (err instanceof MalformedReviewFileError) {
      return {
        documentPath: norm,
        reviewFilePath,
        items: [],
        parseError: err.message,
      };
    }
    throw err;
  }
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
    if (entry.name.startsWith(".")) continue;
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

    let items: ReviewItem[];
    try {
      items = readRawReviewItems(cfg, docPath);
    } catch {
      // Skip malformed review files individually so other documents' summaries still load
      continue;
    }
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
  ambiguousIds: string[];
  items: ResolvedReviewItem[];
} {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new HttpError(400, "At least one review item is required");
  }
  const norm = normalizeDocPath(documentPath);
  const absDoc = safeResolveBlogPath(cfg, norm);
  if (!fs.existsSync(absDoc) || !fs.statSync(absDoc).isFile()) {
    throw new HttpError(404, `Document not found: ${norm}`);
  }

  // Will throw MalformedReviewFileError (409) if existing JSON is broken, preventing overwrite
  const existing = readRawReviewItems(cfg, norm);
  const usedIds = new Set(existing.map((i) => i.id));
  const nowIso = new Date().toISOString();
  const createdRaw: ReviewItem[] = [];

  for (let idx = 0; idx < inputs.length; idx++) {
    const item = validateStrictCreateItem(inputs[idx], idx, nowIso);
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
  const ambiguousIds = created
    .filter((i) => i.resolvedAnchor?.ambiguous)
    .map((i) => i.id);

  return {
    documentPath: norm,
    reviewFilePath,
    created,
    outdatedIds,
    ambiguousIds,
    items: resolvedAll,
  };
}

export function updateReviewItem(
  cfg: InternalConfig,
  documentPath: string,
  id: string,
  patch: Record<string, unknown>
): DocumentReviewsResponse {
  const norm = normalizeDocPath(documentPath);
  const items = readRawReviewItems(cfg, norm);
  const idx = items.findIndex((i) => i.id === id);
  if (idx === -1) {
    throw new HttpError(404, `Review item not found: ${id}`);
  }

  const nowIso = new Date().toISOString();
  const cur = items[idx];
  const next: ReviewItem = { ...cur, updatedAt: nowIso };

  // Validate ALL fields before writing anything to disk
  if (patch.status !== undefined) {
    next.status = parseStrictStatus(patch.status);
    if (next.status === "open") {
      delete next.resolvedAt;
    } else if (!next.resolvedAt) {
      next.resolvedAt = nowIso;
    }
  }
  if (patch.comment !== undefined) {
    if (typeof patch.comment !== "string") {
      throw new HttpError(400, "comment must be a string");
    }
    next.comment = patch.comment;
  }
  if (patch.title !== undefined) {
    if (patch.title === null || patch.title === "") {
      delete next.title;
    } else if (typeof patch.title === "string") {
      const trimmed = patch.title.trim();
      if (trimmed) next.title = trimmed;
      else delete next.title;
    } else {
      throw new HttpError(400, "title must be a string or null");
    }
  }
  if (patch.category !== undefined) {
    if (patch.category === null || patch.category === "") {
      delete next.category;
    } else if (typeof patch.category === "string") {
      const trimmed = patch.category.trim().toLowerCase();
      if (trimmed) next.category = trimmed;
      else delete next.category;
    } else {
      throw new HttpError(400, "category must be a string or null");
    }
  }
  if (patch.severity !== undefined) {
    next.severity = parseStrictSeverity(patch.severity);
  }
  if (patch.replacement !== undefined) {
    if (next.kind !== "suggestion") {
      throw new HttpError(400, "Cannot set replacement on a comment item");
    }
    if (typeof patch.replacement !== "string") {
      throw new HttpError(400, "replacement must be a string");
    }
    next.replacement = patch.replacement;
  }
  if (patch.alternatives !== undefined) {
    if (next.kind !== "suggestion") {
      throw new HttpError(400, "Cannot set alternatives on a comment item");
    }
    if (patch.alternatives === null) {
      delete next.alternatives;
    } else if (
      Array.isArray(patch.alternatives) &&
      patch.alternatives.every((v) => typeof v === "string")
    ) {
      const clean = Array.from(
        new Set((patch.alternatives as string[]).filter((v) => v !== next.replacement))
      );
      if (clean.length > 0) next.alternatives = clean;
      else delete next.alternatives;
    } else {
      throw new HttpError(400, "alternatives must be an array of strings or null");
    }
  }
  if (patch.anchor !== undefined) {
    const validatedAnchor = validateStrictAnchor(patch.anchor);
    if (next.kind === "suggestion" && validatedAnchor === null) {
      throw new HttpError(400, "Suggestion items cannot have a null anchor");
    }
    next.anchor = validatedAnchor;
  }
  if (patch.appliedReplacement !== undefined) {
    if (patch.appliedReplacement === null) {
      delete next.appliedReplacement;
    } else if (typeof patch.appliedReplacement === "string") {
      next.appliedReplacement = patch.appliedReplacement;
    } else {
      throw new HttpError(400, "appliedReplacement must be a string or null");
    }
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
  if (typeof reply.text !== "string" || !reply.text.trim()) {
    throw new HttpError(400, "Reply text cannot be empty");
  }
  const text = reply.text.trim();
  const norm = normalizeDocPath(documentPath);
  const items = readRawReviewItems(cfg, norm);
  const idx = items.findIndex((i) => i.id === id);
  if (idx === -1) {
    throw new HttpError(404, `Review item not found: ${id}`);
  }

  const nowIso = new Date().toISOString();
  const nextReply: ReviewReply = {
    id: generateId("rep"),
    author: typeof reply.author === "string" && reply.author.trim() ? reply.author.trim() : "Liam",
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
  const exists = items.some((i) => i.id === id);
  if (!exists) {
    throw new HttpError(404, `Review item not found: ${id}`);
  }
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
