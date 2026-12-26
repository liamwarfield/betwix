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
  constructor(public status: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

export class MalformedReviewFileError extends HttpError {
  constructor(public reviewFilePath: string, detail: string) {
    super(409, `Malformed review file "${reviewFilePath}": ${detail}`);
    this.name = "MalformedReviewFileError";
  }
}

const VALID_STATUSES = new Set<ReviewItemStatus>(["open", "accepted", "rejected", "resolved"]);
const SEVERITY_ALIASES: Record<string, ReviewSeverity> = {
  high: "high",
  critical: "high",
  error: "high",
  important: "high",
  normal: "normal",
  low: "low",
  minor: "low",
  nit: "low",
  nitpick: "low",
  info: "low",
};

export const normalizeDocPath = (p: string) => p.replace(/\\/g, "/").replace(/^\/+/, "");

function safeResolve(cfg: InternalConfig, relPath: string): string {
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
  const norm = normalizeDocPath(reviewRelPath);
  const prefix = `${REVIEWS_DIR_REL}/`;
  if (!norm.startsWith(prefix) || !norm.endsWith(".json")) return null;
  return norm.slice(prefix.length, -5) || null;
}

const genId = (prefix: string) =>
  `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

function stableFallbackId(raw: Record<string, unknown>): string {
  const a = raw.anchor as Record<string, unknown> | undefined;
  const quote = typeof a?.quote === "string" ? a.quote : typeof raw.quote === "string" ? raw.quote : "";
  const seed = JSON.stringify([raw.kind ?? "", quote, raw.replacement ?? "", raw.title ?? "", raw.comment ?? ""]);
  return `rev_${crypto.createHash("sha1").update(seed).digest("hex").slice(0, 10)}`;
}

function parseSeverity(val: unknown, strict: boolean): ReviewSeverity {
  if (val === "high" || val === "normal" || val === "low") return val;
  if (strict) throw new HttpError(400, `Invalid severity "${String(val)}"`);
  return typeof val === "string" ? SEVERITY_ALIASES[val.trim().toLowerCase()] ?? "normal" : "normal";
}

function parseStatus(val: unknown, strict: boolean): ReviewItemStatus {
  if (typeof val === "string" && VALID_STATUSES.has(val as ReviewItemStatus)) {
    return val as ReviewItemStatus;
  }
  if (strict) throw new HttpError(400, `Invalid status "${String(val)}"`);
  return "open";
}

function parseAnchor(rawAnchor: unknown, strict: boolean, shorthand?: Record<string, unknown>): ReviewAnchor | null {
  let src: Record<string, unknown> | null = null;
  if (rawAnchor === null || rawAnchor === undefined) {
    if (!strict && shorthand && typeof shorthand.quote === "string") src = shorthand;
    else return null;
  } else if (typeof rawAnchor === "object" && !Array.isArray(rawAnchor)) {
    src = rawAnchor as Record<string, unknown>;
  } else if (strict) {
    throw new HttpError(400, "anchor must be an object or null");
  } else {
    return null;
  }

  if (typeof src.quote !== "string" || !src.quote) {
    if (strict) throw new HttpError(400, "anchor.quote must be a non-empty string");
    return null;
  }

  const anchor: ReviewAnchor = { quote: src.quote };
  for (const field of ["before", "after"] as const) {
    if (src[field] !== undefined) {
      if (typeof src[field] !== "string") {
        if (strict) throw new HttpError(400, `anchor.${field} must be a string`);
      } else if (src[field]) {
        anchor[field] = src[field] as string;
      }
    }
  }
  const lh = src.lineHint ?? src.line;
  if (lh !== undefined) {
    if (typeof lh !== "number" || !Number.isFinite(lh) || lh <= 0) {
      if (strict) throw new HttpError(400, "anchor.lineHint must be a positive number");
    } else {
      anchor.lineHint = Math.floor(lh);
    }
  }
  return anchor;
}

function parseAlternatives(raw: unknown, replacement: string | undefined, strict: boolean): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || (strict && !raw.every((v) => typeof v === "string"))) {
    if (strict) throw new HttpError(400, "alternatives must be an array of strings");
    return undefined;
  }
  const clean = Array.from(
    new Set(raw.filter((v): v is string => typeof v === "string" && v !== replacement))
  );
  return clean.length > 0 ? clean : undefined;
}

function parseReplies(raw: unknown, fallbackIso: string): ReviewReply[] {
  if (!Array.isArray(raw)) return [];
  const out: ReviewReply[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const text = typeof o.text === "string" ? o.text.trim() : "";
    if (!text) continue;
    const author = typeof o.author === "string" && o.author.trim() ? o.author.trim() : "Agent";
    const createdAt = typeof o.createdAt === "string" && o.createdAt.trim() ? o.createdAt.trim() : fallbackIso;
    const id =
      typeof o.id === "string" && o.id.trim()
        ? o.id.trim()
        : `rep_${crypto.createHash("sha1").update(`${author}:${text}:${createdAt}`).digest("hex").slice(0, 8)}`;
    out.push({ id, author, text, createdAt });
  }
  return out;
}

function parseItem(
  rawInput: unknown,
  opts: { strict: boolean; fallbackIso: string; idx?: number }
): ReviewItem | null {
  const { strict, fallbackIso, idx } = opts;
  const label = idx !== undefined ? `Item at index ${idx}` : "Item";
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    if (strict) throw new HttpError(400, `${label} must be an object`);
    return null;
  }
  const raw = rawInput as Record<string, unknown>;

  let kind: ReviewItemKind;
  if (raw.kind === "comment" || raw.kind === "suggestion") {
    kind = raw.kind;
  } else if (strict) {
    throw new HttpError(400, `${label} has invalid kind "${String(raw.kind)}"`);
  } else {
    const lower = typeof raw.kind === "string" ? raw.kind.trim().toLowerCase() : undefined;
    kind = lower === "suggestion" || (lower === undefined && typeof raw.replacement === "string")
      ? "suggestion"
      : "comment";
  }

  const checkStr = (name: string, allowNull = false) => {
    const v = raw[name];
    if (v !== undefined && !(allowNull && v === null) && typeof v !== "string") {
      if (strict) throw new HttpError(400, `${label}: ${name} must be a string`);
      return undefined;
    }
    return typeof v === "string" ? v : undefined;
  };

  const comment = checkStr("comment") ?? "";
  const title = checkStr("title", true)?.trim() || undefined;
  const author = checkStr("author")?.trim() || "Agent";
  const category = checkStr("category", true)?.trim().toLowerCase() || undefined;
  const severity = raw.severity === undefined ? "normal" : parseSeverity(raw.severity, strict);
  const status = strict ? "open" : parseStatus(raw.status, false);
  const anchor = parseAnchor(raw.anchor, strict, raw);

  if (kind === "suggestion" && strict) {
    if (!anchor) throw new HttpError(400, `${label}: suggestion must include anchor.quote`);
    if (typeof raw.replacement !== "string") {
      throw new HttpError(400, `${label}: suggestion must include a string "replacement"`);
    }
  } else if (kind === "comment" && strict && !comment.trim() && !title) {
    throw new HttpError(400, `${label}: comment must include non-empty comment text or title`);
  }

  const createdAt = !strict && typeof raw.createdAt === "string" && raw.createdAt.trim()
    ? raw.createdAt.trim()
    : fallbackIso;
  const id = typeof raw.id === "string" && raw.id.trim()
    ? raw.id.trim()
    : strict
      ? genId("rev")
      : stableFallbackId(raw);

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
    ...(!strict && typeof raw.updatedAt === "string" && raw.updatedAt.trim() ? { updatedAt: raw.updatedAt.trim() } : {}),
    ...(!strict && typeof raw.resolvedAt === "string" && raw.resolvedAt.trim() ? { resolvedAt: raw.resolvedAt.trim() } : {}),
    ...(!strict && typeof raw.appliedReplacement === "string" ? { appliedReplacement: raw.appliedReplacement } : {}),
    replies: strict ? [] : parseReplies(raw.replies, createdAt),
  };

  if (kind === "suggestion") {
    if (typeof raw.replacement === "string") item.replacement = raw.replacement;
    const alts = parseAlternatives(raw.alternatives, item.replacement, strict);
    if (alts) item.alternatives = alts;
  } else if (strict && raw.alternatives !== undefined) {
    parseAlternatives(raw.alternatives, undefined, true);
  }

  return item;
}

function readRawReviewItems(cfg: InternalConfig, documentPath: string): ReviewItem[] {
  const norm = normalizeDocPath(documentPath);
  safeResolve(cfg, norm);
  const reviewRel = getReviewFileRelPath(norm);
  const reviewAbs = safeResolve(cfg, reviewRel);
  if (!fs.existsSync(reviewAbs) || !fs.statSync(reviewAbs).isFile()) return [];

  const fallbackIso = new Date(fs.statSync(reviewAbs).mtimeMs).toISOString();
  const text = fs.readFileSync(reviewAbs, "utf8").trim();
  if (!text) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new MalformedReviewFileError(reviewRel, err instanceof Error ? err.message : "Invalid JSON");
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
      ? (parsed as { items: unknown[] }).items
      : null;
  if (!rawList) {
    throw new MalformedReviewFileError(reviewRel, 'Expected a JSON array or {"items": [...]}');
  }

  const items: ReviewItem[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    const item = parseItem(raw, { strict: false, fallbackIso });
    if (!item) continue;
    let id = item.id;
    for (let n = 2; seen.has(id); n++) id = `${item.id}_${n}`;
    item.id = id;
    seen.add(id);
    items.push(item);
  }
  return items;
}

function writeReviewItems(cfg: InternalConfig, documentPath: string, items: ReviewItem[]): string {
  const norm = normalizeDocPath(documentPath);
  safeResolve(cfg, norm);
  const reviewRel = getReviewFileRelPath(norm);
  const reviewAbs = safeResolve(cfg, reviewRel);

  if (items.length === 0) {
    if (fs.existsSync(reviewAbs)) {
      fs.unlinkSync(reviewAbs);
      const reviewsRoot = safeResolve(cfg, REVIEWS_DIR_REL);
      let cur = path.dirname(reviewAbs);
      while (cur.startsWith(reviewsRoot) && cur !== reviewsRoot) {
        try {
          if (fs.readdirSync(cur).length > 0) break;
          fs.rmdirSync(cur);
          cur = path.dirname(cur);
        } catch {
          break;
        }
      }
    }
    return reviewRel;
  }

  const payload: DocumentReviewFile = { version: 1, documentPath: norm, items };
  const dir = path.dirname(reviewAbs);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(reviewAbs)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, reviewAbs);
  return reviewRel;
}

function buildResponse(cfg: InternalConfig, docPath: string, items: ReviewItem[], overrideDocText?: string): DocumentReviewsResponse {
  const norm = normalizeDocPath(docPath);
  const abs = safeResolve(cfg, norm);
  const docText =
    overrideDocText ?? (fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, "utf8") : "");
  return {
    documentPath: norm,
    reviewFilePath: getReviewFileRelPath(norm),
    items: resolveReviewItems(docText, items),
  };
}

export function getDocumentReviews(cfg: InternalConfig, documentPath: string, overrideDocText?: string): DocumentReviewsResponse {
  const norm = normalizeDocPath(documentPath);
  try {
    return buildResponse(cfg, norm, readRawReviewItems(cfg, norm), overrideDocText);
  } catch (err) {
    if (err instanceof MalformedReviewFileError) {
      return { documentPath: norm, reviewFilePath: getReviewFileRelPath(norm), items: [], parseError: err.message };
    }
    throw err;
  }
}

export function listReviewSummaries(cfg: InternalConfig): DocumentReviewsSummary[] {
  const root = path.resolve(cfg.blogRoot);
  const reviewsRoot = path.join(root, REVIEWS_DIR_REL);
  if (!fs.existsSync(reviewsRoot)) return [];

  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith(".json")) files.push(full);
    }
  };
  walk(reviewsRoot);

  const summaries: DocumentReviewsSummary[] = [];
  for (const abs of files) {
    const docPath = docPathFromReviewRelPath(path.relative(root, abs));
    if (!docPath) continue;
    let items: ReviewItem[];
    try {
      items = readRawReviewItems(cfg, docPath);
    } catch {
      continue;
    }
    if (items.length === 0) continue;
    let open = 0, suggestions = 0, comments = 0, high = 0, resolved = 0;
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
    summaries.push({ documentPath: docPath, open, suggestions, comments, high, resolved });
  }
  return summaries.sort((a, b) => a.documentPath.localeCompare(b.documentPath));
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
  const absDoc = safeResolve(cfg, norm);
  if (!fs.existsSync(absDoc) || !fs.statSync(absDoc).isFile()) {
    throw new HttpError(404, `Document not found: ${norm}`);
  }

  const existing = readRawReviewItems(cfg, norm);
  const usedIds = new Set(existing.map((i) => i.id));
  const nowIso = new Date().toISOString();
  const createdIds = new Set<string>();

  for (let idx = 0; idx < inputs.length; idx++) {
    const item = parseItem(inputs[idx], { strict: true, fallbackIso: nowIso, idx })!;
    while (usedIds.has(item.id)) item.id = genId("rev");
    usedIds.add(item.id);
    createdIds.add(item.id);
    existing.push(item);
  }

  const reviewFilePath = writeReviewItems(cfg, norm, existing);
  const resolvedAll = resolveReviewItems(fs.readFileSync(absDoc, "utf8"), existing);
  const created = resolvedAll.filter((i) => createdIds.has(i.id));
  return {
    documentPath: norm,
    reviewFilePath,
    created,
    outdatedIds: created.filter((i) => i.outdated).map((i) => i.id),
    ambiguousIds: created.filter((i) => i.resolvedAnchor?.ambiguous).map((i) => i.id),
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
  if (idx === -1) throw new HttpError(404, `Review item not found: ${id}`);

  const nowIso = new Date().toISOString();
  const next: ReviewItem = { ...items[idx], updatedAt: nowIso };

  if (patch.status !== undefined) {
    next.status = parseStatus(patch.status, true);
    if (next.status === "open") delete next.resolvedAt;
    else if (!next.resolvedAt) next.resolvedAt = nowIso;
  }
  if (patch.comment !== undefined) {
    if (typeof patch.comment !== "string") throw new HttpError(400, "comment must be a string");
    next.comment = patch.comment;
  }
  if (patch.title !== undefined) {
    if (patch.title !== null && typeof patch.title !== "string") throw new HttpError(400, "title must be a string or null");
    const t = typeof patch.title === "string" ? patch.title.trim() : "";
    if (t) next.title = t;
    else delete next.title;
  }
  if (patch.category !== undefined) {
    if (patch.category !== null && typeof patch.category !== "string") throw new HttpError(400, "category must be a string or null");
    const c = typeof patch.category === "string" ? patch.category.trim().toLowerCase() : "";
    if (c) next.category = c;
    else delete next.category;
  }
  if (patch.severity !== undefined) next.severity = parseSeverity(patch.severity, true);
  if (patch.replacement !== undefined) {
    if (next.kind !== "suggestion") throw new HttpError(400, "Cannot set replacement on a comment item");
    if (typeof patch.replacement !== "string") throw new HttpError(400, "replacement must be a string");
    next.replacement = patch.replacement;
  }
  if (patch.alternatives !== undefined) {
    if (next.kind !== "suggestion") throw new HttpError(400, "Cannot set alternatives on a comment item");
    const alts = parseAlternatives(patch.alternatives, next.replacement, true);
    if (alts) next.alternatives = alts;
    else delete next.alternatives;
  }
  if (patch.anchor !== undefined) {
    const a = parseAnchor(patch.anchor, true);
    if (next.kind === "suggestion" && !a) throw new HttpError(400, "Suggestion items cannot have a null anchor");
    next.anchor = a;
  }
  if (patch.appliedReplacement !== undefined) {
    if (patch.appliedReplacement === null) delete next.appliedReplacement;
    else if (typeof patch.appliedReplacement === "string") next.appliedReplacement = patch.appliedReplacement;
    else throw new HttpError(400, "appliedReplacement must be a string or null");
  }

  items[idx] = next;
  writeReviewItems(cfg, norm, items);
  return buildResponse(cfg, norm, items);
}

export function addReviewReply(
  cfg: InternalConfig,
  documentPath: string,
  id: string,
  reply: { author?: string; text: string }
): DocumentReviewsResponse {
  const text = typeof reply.text === "string" ? reply.text.trim() : "";
  if (!text) throw new HttpError(400, "Reply text cannot be empty");
  const norm = normalizeDocPath(documentPath);
  const items = readRawReviewItems(cfg, norm);
  const idx = items.findIndex((i) => i.id === id);
  if (idx === -1) throw new HttpError(404, `Review item not found: ${id}`);

  const nowIso = new Date().toISOString();
  items[idx] = {
    ...items[idx],
    updatedAt: nowIso,
    replies: [
      ...items[idx].replies,
      {
        id: genId("rep"),
        author: typeof reply.author === "string" && reply.author.trim() ? reply.author.trim() : "Liam",
        text,
        createdAt: nowIso,
      },
    ],
  };
  writeReviewItems(cfg, norm, items);
  return buildResponse(cfg, norm, items);
}

export function deleteReviewItem(cfg: InternalConfig, documentPath: string, id: string): DocumentReviewsResponse {
  const norm = normalizeDocPath(documentPath);
  const items = readRawReviewItems(cfg, norm);
  const filtered = items.filter((i) => i.id !== id);
  if (filtered.length === items.length) throw new HttpError(404, `Review item not found: ${id}`);
  writeReviewItems(cfg, norm, filtered);
  return buildResponse(cfg, norm, filtered);
}

export function clearResolvedReviews(cfg: InternalConfig, documentPath: string): DocumentReviewsResponse {
  const norm = normalizeDocPath(documentPath);
  const openOnly = readRawReviewItems(cfg, norm).filter((i) => i.status === "open");
  writeReviewItems(cfg, norm, openOnly);
  return buildResponse(cfg, norm, openOnly);
}
