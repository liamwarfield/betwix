import fs from "node:fs";
import path from "node:path";
import type {
  MediaGroupSummary,
  MediaInventory,
  MediaItem,
  MediaKind,
  MediaStatus,
} from "../shared/types";
import { classifyBlogFile } from "../shared/typstMeta";
import type { InternalConfig } from "./config";
import {
  headPublicMedia,
  listR2ObjectsS3,
  type HeadCheckResult,
  type R2ObjectInfo,
} from "./r2";

const MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".js": "application/javascript",
  ".ts": "text/typescript",
  ".css": "text/css",
  ".json": "application/json",
};

export function guessContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] ?? "application/octet-stream";
}

export function classifyMediaKind(filePath: string): MediaKind {
  const ext = path.extname(filePath).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif", ".ico"].includes(ext)) {
    return "image";
  }
  if ([".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac"].includes(ext)) {
    return "audio";
  }
  if ([".mp4", ".webm", ".mkv", ".mov"].includes(ext)) {
    return "video";
  }
  if ([".js", ".ts", ".css", ".scss", ".sass"].includes(ext)) {
    return "code";
  }
  if ([".json", ".csv", ".tsv", ".yaml", ".yml"].includes(ext)) {
    return "data";
  }
  return "other";
}

// In-memory cache of HEAD checks when S3 listing credentials aren't configured
const headCache = new Map<string, HeadCheckResult>();

export function clearHeadCache(key?: string): void {
  if (key) headCache.delete(key);
  else headCache.clear();
}

export function setHeadCache(key: string, result: HeadCheckResult): void {
  headCache.set(key, result);
}

interface ParsedTypstMediaRefs {
  localAssetRefs: Map<string, { referencedBy: Set<string>; kind: "typst-image" | "typst-asset" }>;
  expectedR2Keys: Map<
    string,
    {
      referencedBy: Set<string>;
      postSlug: string;
      localCandidate: string | null;
      kind: "r2-url" | "r2-clips-json";
    }
  >;
}

/**
 * Parse all `.typ` files under `content/` to discover:
 *  - local `/assets/...` references (`#image(...)`, `image(...)`, `asset.image(...)`, `asset.file(...)`, `image-compare(...)`)
 *  - direct R2 URLs (`https://blog.lwarfield.dev/media/<key>`)
 *  - structured `viz-clips` declarations (`base: "https://.../media/<prefix>/"` + `slugs: json("<path>")`)
 */
export function scanTypstMediaReferences(
  blogRoot: string,
  publicBaseUrl: string
): ParsedTypstMediaRefs {
  const localAssetRefs = new Map<
    string,
    { referencedBy: Set<string>; kind: "typst-image" | "typst-asset" }
  >();
  const expectedR2Keys = new Map<
    string,
    {
      referencedBy: Set<string>;
      postSlug: string;
      localCandidate: string | null;
      kind: "r2-url" | "r2-clips-json";
    }
  >();

  const contentDir = path.join(blogRoot, "content");
  if (!fs.existsSync(contentDir)) {
    return { localAssetRefs, expectedR2Keys };
  }

  const typFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".typ")) {
        typFiles.push(path.relative(blogRoot, full).replace(/\\/g, "/"));
      }
    }
  };
  walk(contentDir);

  const normalizedBase = publicBaseUrl.replace(/\/?$/, "/");
  const escapedBase = normalizedBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  for (const relTyp of typFiles) {
    const raw = fs.readFileSync(path.join(blogRoot, relTyp), "utf8");
    // Strip single-line comments so commented-out refs aren't treated as active
    const uncommented = raw.replace(/(^|\s)\/\/[^\n]*/g, "$1");
    const { slug: postSlug } = classifyBlogFile(relTyp);

    // Resolve simple `#let <var> = "/assets/..."` bindings (e.g. `#let viz-dir = "/assets/..."`)
    const letStrings = new Map<string, string>();
    const letRegex = /#let\s+([a-zA-Z0-9_-]+)\s*=\s*"([^"]+)"/g;
    let lm: RegExpExecArray | null;
    while ((lm = letRegex.exec(uncommented)) !== null) {
      letStrings.set(lm[1], lm[2]);
    }

    // 1. Direct `/assets/...` string literals
    const assetLiteralRegex = /"(\/?assets\/[^"\s]+)"/g;
    let am: RegExpExecArray | null;
    while ((am = assetLiteralRegex.exec(uncommented)) !== null) {
      const p = am[1].replace(/^\/+/, "");
      if (p.endsWith("/")) continue;
      const existing = localAssetRefs.get(p) ?? {
        referencedBy: new Set<string>(),
        kind: classifyMediaKind(p) === "image" ? "typst-image" : "typst-asset",
      };
      existing.referencedBy.add(relTyp);
      localAssetRefs.set(p, existing);
    }

    // 2. Concatenated `<var> + "file"` references (e.g. `viz-dir + "viz.js"`)
    const concatRegex = /\b([a-zA-Z0-9_-]+)\s*\+\s*"([^"]+)"/g;
    let cm: RegExpExecArray | null;
    while ((cm = concatRegex.exec(uncommented)) !== null) {
      const base = letStrings.get(cm[1]);
      if (!base) continue;
      const joined = (base + cm[2]).replace(/^\/+/, "");
      if (!joined.startsWith("assets/") || joined.endsWith("/")) continue;
      const existing = localAssetRefs.get(joined) ?? {
        referencedBy: new Set<string>(),
        kind: "typst-asset" as const,
      };
      existing.referencedBy.add(relTyp);
      localAssetRefs.set(joined, existing);
    }

    // 3. Structured `base: "https://.../media/<prefix>/"` + `slugs: json(...)` (Gemini Decision clips)
    const clipsBlockRegex = new RegExp(
      `base\\s*:\\s*"(${escapedBase}[^"]+)"[\\s\\S]{0,240}?slugs\\s*:\\s*json\\(([^)]+)\\)`,
      "g"
    );
    let clm: RegExpExecArray | null;
    while ((clm = clipsBlockRegex.exec(uncommented)) !== null) {
      const fullBaseUrl = clm[1].replace(/\/?$/, "/");
      const keyPrefix = fullBaseUrl.slice(normalizedBase.length);
      const jsonArg = clm[2].trim();

      // Resolve `viz-dir + "clips.json"` or `"/assets/.../clips.json"`
      let jsonRelPath: string | null = null;
      const directJson = /^"([^"]+)"$/.exec(jsonArg);
      const concatJson = /^([a-zA-Z0-9_-]+)\s*\+\s*"([^"]+)"$/.exec(jsonArg);
      if (directJson) {
        jsonRelPath = directJson[1].replace(/^\/+/, "");
      } else if (concatJson && letStrings.has(concatJson[1])) {
        jsonRelPath = (letStrings.get(concatJson[1])! + concatJson[2]).replace(/^\/+/, "");
      }

      if (jsonRelPath) {
        const jsonAbs = path.join(blogRoot, jsonRelPath);
        if (fs.existsSync(jsonAbs)) {
          try {
            const slugs = JSON.parse(fs.readFileSync(jsonAbs, "utf8"));
            if (Array.isArray(slugs)) {
              const localDir = path.dirname(jsonRelPath);
              const subDirName = keyPrefix.split("/").filter(Boolean).pop() ?? "clips";
              for (const s of slugs) {
                if (typeof s !== "string") continue;
                const r2Key = `${keyPrefix}${s}.mp3`;
                const localCandidate = `${localDir}/${subDirName}/${s}.mp3`;
                const entry = expectedR2Keys.get(r2Key) ?? {
                  referencedBy: new Set<string>(),
                  postSlug,
                  localCandidate,
                  kind: "r2-clips-json" as const,
                };
                entry.referencedBy.add(relTyp);
                expectedR2Keys.set(r2Key, entry);
              }
            }
          } catch {
            // ignore invalid JSON
          }
        }
      }
    }

    // 4. Direct R2 media URLs (`https://blog.lwarfield.dev/media/<key>`)
    const directR2Regex = new RegExp(`"(${escapedBase}[^"\\s]+)"`, "g");
    let rm: RegExpExecArray | null;
    while ((rm = directR2Regex.exec(uncommented)) !== null) {
      const url = rm[1];
      if (url.endsWith("/")) continue; // base prefix, already handled above
      const key = decodeURIComponent(url.slice(normalizedBase.length));
      if (!key) continue;
      const entry = expectedR2Keys.get(key) ?? {
        referencedBy: new Set<string>(),
        postSlug,
        localCandidate: null,
        kind: "r2-url" as const,
      };
      entry.referencedBy.add(relTyp);
      expectedR2Keys.set(key, entry);
    }
  }

  return { localAssetRefs, expectedR2Keys };
}

interface LocalAssetFile {
  relPath: string; // e.g. "assets/layer-scope/layer-scope.png"
  postSlug: string;
  size: number;
  gitignored: boolean;
}

function scanLocalAssets(blogRoot: string): LocalAssetFile[] {
  const assetsDir = path.join(blogRoot, "assets");
  if (!fs.existsSync(assetsDir)) return [];

  const files: LocalAssetFile[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const relPath = path.relative(blogRoot, full).replace(/\\/g, "/");
        const parts = relPath.split("/");
        const postSlug = parts.length >= 3 ? parts[1] : "_root";
        const stat = fs.statSync(full);
        const gitignored = relPath.endsWith(".mp3");
        files.push({ relPath, postSlug, size: stat.size, gitignored });
      }
    }
  };
  walk(assetsDir);
  return files;
}

/**
 * Optional repo-level `media-manifest.json` mapping local asset paths -> R2 keys
 * so newly migrated assets are paired cleanly even before their `.typ` file is rewritten.
 */
export function loadMediaManifest(blogRoot: string): Record<string, string> {
  const manifestPath = path.join(blogRoot, "media-manifest.json");
  if (!fs.existsSync(manifestPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const map: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") map[k.replace(/^\/+/, "")] = v.replace(/^\/+/, "");
      }
      return map;
    }
  } catch {
    // ignore
  }
  return {};
}

export function saveMediaManifestEntry(
  blogRoot: string,
  localPath: string,
  r2Key: string
): void {
  const manifestPath = path.join(blogRoot, "media-manifest.json");
  const current = loadMediaManifest(blogRoot);
  current[localPath.replace(/^\/+/, "")] = r2Key.replace(/^\/+/, "");
  const sorted = Object.fromEntries(Object.entries(current).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(manifestPath, JSON.stringify(sorted, null, 2) + "\n", "utf8");
}

function deriveGroupKey(postSlug: string, relPathOrKey: string): { groupKey: string; label: string; r2Prefix: string | null } {
  // Check if it looks like `<postSlug>/<version>/<subdir>/<file>` (R2) or `assets/<postSlug>/<subdir>/<file>` (local)
  const clean = relPathOrKey.replace(/^assets\//, "");
  const segs = clean.split("/");
  if (segs.length >= 4 && segs[0] === postSlug) {
    const subdir = segs.slice(1, -1).join("/");
    return {
      groupKey: `${postSlug}/${segs[segs.length - 2]}`,
      label: `${postSlug} / ${segs[segs.length - 2]}`,
      r2Prefix: `${postSlug}/${subdir}/`,
    };
  }
  if (segs.length >= 3 && segs[0] === postSlug) {
    const subdir = segs[1];
    return {
      groupKey: `${postSlug}/${subdir}`,
      label: `${postSlug} / ${subdir}`,
      r2Prefix: null,
    };
  }
  return {
    groupKey: postSlug,
    label: postSlug,
    r2Prefix: null,
  };
}

export async function buildMediaInventory(
  cfg: InternalConfig,
  opts?: { verifySampleHeads?: boolean }
): Promise<MediaInventory> {
  const localFiles = scanLocalAssets(cfg.blogRoot);
  const { localAssetRefs, expectedR2Keys } = scanTypstMediaReferences(
    cfg.blogRoot,
    cfg.r2PublicBaseUrl
  );
  const manifest = loadMediaManifest(cfg.blogRoot);
  const publicBase = cfg.r2PublicBaseUrl.replace(/\/?$/, "/");

  // Map localPath -> LocalAssetFile
  const localByPath = new Map<string, LocalAssetFile>();
  for (const lf of localFiles) {
    localByPath.set(lf.relPath, lf);
  }

  // Fetch R2 listing if S3 credentials are configured
  const hasS3 = Boolean(cfg.r2AccountId && cfg.r2AccessKeyId && cfg.r2SecretAccessKey);
  let r2Mode: "s3" | "head_fallback" = hasS3 ? "s3" : "head_fallback";
  let r2Error: string | undefined;
  const r2ObjectsByKey = new Map<string, R2ObjectInfo>();

  if (hasS3) {
    try {
      const list = await listR2ObjectsS3(cfg);
      for (const obj of list) {
        r2ObjectsByKey.set(obj.key, obj);
      }
    } catch (err) {
      r2Mode = "head_fallback";
      r2Error = err instanceof Error ? err.message : String(err);
    }
  }

  // In fallback mode, optionally verify small sets of direct R2 URLs via HEAD (up to 15)
  if (r2Mode === "head_fallback" && opts?.verifySampleHeads) {
    const directKeys = [...expectedR2Keys.entries()]
      .filter(([, info]) => info.kind === "r2-url")
      .map(([k]) => k)
      .slice(0, 15);
    await Promise.all(
      directKeys.map(async (key) => {
        if (!headCache.has(key)) {
          headCache.set(key, await headPublicMedia(publicBase, key));
        }
      })
    );
  }

  const items: MediaItem[] = [];
  const consumedLocalPaths = new Set<string>();
  const consumedR2Keys = new Set<string>();

  // 1. Reconcile all expected R2 keys (from posts' R2 URLs + clips.json)
  for (const [r2Key, info] of expectedR2Keys.entries()) {
    consumedR2Keys.add(r2Key);
    const localMatch =
      info.localCandidate && localByPath.has(info.localCandidate)
        ? localByPath.get(info.localCandidate)!
        : null;
    if (localMatch) consumedLocalPaths.add(localMatch.relPath);

    let inR2 = false;
    let r2Size: number | null = null;
    let r2LastModified: string | null = null;
    let r2Etag: string | null = null;
    let verifiedVia: "s3" | "head" | "unverified" = "unverified";

    if (r2Mode === "s3") {
      const obj = r2ObjectsByKey.get(r2Key);
      verifiedVia = "s3";
      if (obj) {
        inR2 = true;
        r2Size = obj.size;
        r2LastModified = obj.lastModified;
        r2Etag = obj.etag;
      }
    } else if (headCache.has(r2Key)) {
      const hc = headCache.get(r2Key)!;
      verifiedVia = "head";
      inR2 = hc.exists;
      r2Size = hc.size;
      r2Etag = hc.etag;
    } else {
      // Referenced via R2 URL / clips.json, not yet verified via S3 or HEAD:
      // Treat as expected in R2 (unverified) — distinguish cleanly in UI via verifiedVia
      inR2 = true;
      verifiedVia = "unverified";
    }

    const status: MediaStatus = inR2
      ? localMatch
        ? "in_r2_and_local"
        : "in_r2_only"
      : "expected_missing_in_r2";

    const grp = deriveGroupKey(info.postSlug, r2Key);
    items.push({
      id: `r2:${r2Key}`,
      postSlug: info.postSlug,
      groupKey: grp.groupKey,
      name: path.basename(r2Key),
      localPath: localMatch ? localMatch.relPath : null,
      localSize: localMatch ? localMatch.size : null,
      r2Key,
      r2Url: `${publicBase}${r2Key}`,
      r2Size,
      r2LastModified,
      r2Etag,
      contentType: guessContentType(r2Key),
      mediaKind: classifyMediaKind(r2Key),
      status,
      referencedBy: [...info.referencedBy],
      referenceKind: info.kind,
      verifiedVia,
      gitignored: localMatch ? localMatch.gitignored : r2Key.endsWith(".mp3"),
    });
  }

  // 2. Reconcile remaining local assets (not already paired via clips.json)
  for (const lf of localFiles) {
    if (consumedLocalPaths.has(lf.relPath)) continue;
    const refInfo = localAssetRefs.get(lf.relPath);
    const manifestR2Key = manifest[lf.relPath] ?? null;

    // Also try matching an R2 key if it ends with the relative path after `assets/`
    let matchedR2Key: string | null = manifestR2Key;
    if (!matchedR2Key && r2Mode === "s3") {
      const suffix = lf.relPath.replace(/^assets\//, "");
      for (const candidateKey of r2ObjectsByKey.keys()) {
        if (consumedR2Keys.has(candidateKey)) continue;
        if (candidateKey === suffix || candidateKey.endsWith(`/${path.basename(lf.relPath)}`) && candidateKey.startsWith(`${lf.postSlug}/`)) {
          matchedR2Key = candidateKey;
          break;
        }
      }
    }

    let inR2 = false;
    let r2Size: number | null = null;
    let r2LastModified: string | null = null;
    let r2Etag: string | null = null;
    let verifiedVia: "s3" | "head" | "unverified" = r2Mode === "s3" ? "s3" : "unverified";

    if (matchedR2Key) {
      consumedR2Keys.add(matchedR2Key);
      if (r2Mode === "s3") {
        const obj = r2ObjectsByKey.get(matchedR2Key);
        if (obj) {
          inR2 = true;
          r2Size = obj.size;
          r2LastModified = obj.lastModified;
          r2Etag = obj.etag;
        }
      } else if (headCache.has(matchedR2Key)) {
        const hc = headCache.get(matchedR2Key)!;
        verifiedVia = "head";
        inR2 = hc.exists;
        r2Size = hc.size;
        r2Etag = hc.etag;
      }
    }

    const status: MediaStatus = inR2 ? "in_r2_and_local" : "local_only";
    const grp = deriveGroupKey(lf.postSlug, lf.relPath);
    items.push({
      id: `local:${lf.relPath}`,
      postSlug: lf.postSlug,
      groupKey: grp.groupKey,
      name: path.basename(lf.relPath),
      localPath: lf.relPath,
      localSize: lf.size,
      r2Key: matchedR2Key,
      r2Url: matchedR2Key ? `${publicBase}${matchedR2Key}` : null,
      r2Size,
      r2LastModified,
      r2Etag,
      contentType: guessContentType(lf.relPath),
      mediaKind: classifyMediaKind(lf.relPath),
      status,
      referencedBy: refInfo ? [...refInfo.referencedBy] : [],
      referenceKind: refInfo ? refInfo.kind : "unreferenced",
      verifiedVia,
      gitignored: lf.gitignored,
    });
  }

  // 3. Any remaining R2 objects (only visible in S3 mode) are ORPHANED in R2!
  if (r2Mode === "s3") {
    for (const [r2Key, obj] of r2ObjectsByKey.entries()) {
      if (consumedR2Keys.has(r2Key)) continue;
      const postSlug = r2Key.split("/")[0] || "_bucket";
      const grp = deriveGroupKey(postSlug, r2Key);
      items.push({
        id: `orphan:${r2Key}`,
        postSlug,
        groupKey: grp.groupKey,
        name: path.basename(r2Key),
        localPath: null,
        localSize: null,
        r2Key,
        r2Url: `${publicBase}${r2Key}`,
        r2Size: obj.size,
        r2LastModified: obj.lastModified,
        r2Etag: obj.etag,
        contentType: guessContentType(r2Key),
        mediaKind: classifyMediaKind(r2Key),
        status: "orphaned_in_r2",
        referencedBy: [],
        referenceKind: "unreferenced",
        verifiedVia: "s3",
        gitignored: false,
      });
    }
  }

  // Build group summaries
  const groupMap = new Map<string, MediaGroupSummary>();
  const stats = {
    total: items.length,
    inR2AndLocal: 0,
    inR2Only: 0,
    localOnly: 0,
    expectedMissingInR2: 0,
    orphanedInR2: 0,
    totalR2Bytes: 0,
    totalLocalBytes: 0,
  };

  for (const item of items) {
    if (item.status === "in_r2_and_local") stats.inR2AndLocal++;
    else if (item.status === "in_r2_only") stats.inR2Only++;
    else if (item.status === "local_only") stats.localOnly++;
    else if (item.status === "expected_missing_in_r2") stats.expectedMissingInR2++;
    else if (item.status === "orphaned_in_r2") stats.orphanedInR2++;

    if (item.r2Size) stats.totalR2Bytes += item.r2Size;
    if (item.localSize) stats.totalLocalBytes += item.localSize;

    const existing = groupMap.get(item.groupKey) ?? {
      groupKey: item.groupKey,
      postSlug: item.postSlug,
      label: item.groupKey.replace("/", " / "),
      r2Prefix: item.r2Key ? item.r2Key.slice(0, item.r2Key.lastIndexOf("/") + 1) : null,
      total: 0,
      inR2: 0,
      localOnly: 0,
      missingInR2: 0,
      orphanedInR2: 0,
      totalBytes: 0,
    };
    existing.total++;
    if (item.status === "in_r2_and_local" || item.status === "in_r2_only") existing.inR2++;
    else if (item.status === "local_only") existing.localOnly++;
    else if (item.status === "expected_missing_in_r2") existing.missingInR2++;
    else if (item.status === "orphaned_in_r2") existing.orphanedInR2++;
    existing.totalBytes += item.r2Size ?? item.localSize ?? 0;
    if (!existing.r2Prefix && item.r2Key) {
      existing.r2Prefix = item.r2Key.slice(0, item.r2Key.lastIndexOf("/") + 1);
    }
    groupMap.set(item.groupKey, existing);
  }

  const groups = [...groupMap.values()].sort((a, b) => a.groupKey.localeCompare(b.groupKey));

  return {
    items,
    groups,
    r2Mode,
    bucket: cfg.r2Bucket,
    publicBaseUrl: publicBase,
    stats,
    r2Error,
    lastScannedAt: new Date().toISOString(),
  };
}

/**
 * Verify a specific list of R2 keys using live Worker HEAD requests (bounded concurrency).
 */
export async function verifyKeysViaHead(
  cfg: InternalConfig,
  keys: string[]
): Promise<Record<string, HeadCheckResult>> {
  const results: Record<string, HeadCheckResult> = {};
  const queue = Array.from(new Set(keys)).slice(0, 200);
  const concurrency = Math.min(16, queue.length);
  const workers = Array.from({ length: concurrency }, async () => {
    while (queue.length > 0) {
      const key = queue.shift()!;
      const res = await headPublicMedia(cfg.r2PublicBaseUrl, key);
      headCache.set(key, res);
      results[key] = res;
    }
  });
  await Promise.all(workers);
  return results;
}
