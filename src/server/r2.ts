import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { InternalConfig } from "./config";

export interface R2ObjectInfo {
  key: string;
  size: number;
  etag: string | null;
  lastModified: string | null;
}

export interface HeadCheckResult {
  exists: boolean;
  status: number;
  size: number | null;
  etag: string | null;
  contentType: string | null;
}

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

function sha256Hex(data: string | Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) =>
    "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

function encodeS3Path(rawPath: string): string {
  return rawPath
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

/**
 * Perform an AWS SigV4 signed request against Cloudflare R2's S3-compatible endpoint.
 */
async function signedR2Fetch(
  cfg: InternalConfig,
  opts: {
    method: "GET" | "HEAD" | "PUT" | "DELETE" | "POST";
    key?: string;
    query?: Record<string, string>;
    body?: Uint8Array | string;
    extraHeaders?: Record<string, string>;
  }
): Promise<Response> {
  if (!cfg.r2AccountId || !cfg.r2AccessKeyId || !cfg.r2SecretAccessKey) {
    throw new Error("R2 S3 API credentials are not configured");
  }
  const host = `${cfg.r2AccountId}.r2.cloudflarestorage.com`;
  const canonicalUri = opts.key
    ? `/${encodeRfc3986(cfg.r2Bucket)}/${encodeS3Path(opts.key)}`
    : `/${encodeRfc3986(cfg.r2Bucket)}`;

  const queryEntries = Object.entries(opts.query ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const canonicalQuery = queryEntries
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");

  const payloadBytes =
    opts.body === undefined
      ? new Uint8Array(0)
      : typeof opts.body === "string"
        ? new TextEncoder().encode(opts.body)
        : opts.body;
  const payloadHash = sha256Hex(payloadBytes);

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = "auto";
  const service = "s3";

  const headersMap: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  for (const [k, v] of Object.entries(opts.extraHeaders ?? {})) {
    headersMap[k.toLowerCase()] = v.trim();
  }

  const sortedHeaderKeys = Object.keys(headersMap).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headersMap[k]}\n`).join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const canonicalRequest = [
    opts.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${cfg.r2SecretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  const authHeader = `AWS4-HMAC-SHA256 Credential=${cfg.r2AccessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const reqHeaders = new Headers();
  for (const [k, v] of Object.entries(headersMap)) {
    if (k !== "host") reqHeaders.set(k, v);
  }
  reqHeaders.set("authorization", authHeader);

  const url = `https://${host}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  return fetch(url, {
    method: opts.method,
    headers: reqHeaders,
    body: opts.method === "GET" || opts.method === "HEAD" ? undefined : Buffer.from(payloadBytes),
  });
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function extractXmlTag(block: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return m ? decodeXmlEntities(m[1]) : null;
}

/**
 * Paginated ListObjectsV2 against the R2 bucket via S3 API.
 */
export async function listR2ObjectsS3(
  cfg: InternalConfig,
  prefix?: string
): Promise<R2ObjectInfo[]> {
  const objects: R2ObjectInfo[] = [];
  let continuationToken: string | null = null;
  let pages = 0;

  while (pages < 100) {
    pages++;
    const query: Record<string, string> = {
      "list-type": "2",
      "max-keys": "1000",
    };
    if (prefix) query.prefix = prefix;
    if (continuationToken) query["continuation-token"] = continuationToken;

    const res = await signedR2Fetch(cfg, { method: "GET", query });
    const xml = await res.text();
    if (!res.ok) {
      const msg = extractXmlTag(xml, "Message") ?? xml.slice(0, 300);
      throw new Error(`R2 ListObjectsV2 failed (${res.status}): ${msg}`);
    }

    const contentRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
    let m: RegExpExecArray | null;
    while ((m = contentRegex.exec(xml)) !== null) {
      const block = m[1];
      const key = extractXmlTag(block, "Key");
      if (!key) continue;
      const sizeStr = extractXmlTag(block, "Size");
      const etag = extractXmlTag(block, "ETag")?.replace(/^"|"$/g, "") ?? null;
      const lastModified = extractXmlTag(block, "LastModified");
      objects.push({
        key,
        size: sizeStr ? Number(sizeStr) : 0,
        etag,
        lastModified,
      });
    }

    const isTruncated = extractXmlTag(xml, "IsTruncated") === "true";
    continuationToken = extractXmlTag(xml, "NextContinuationToken");
    if (!isTruncated || !continuationToken) break;
  }

  return objects;
}

export async function headR2ObjectS3(cfg: InternalConfig, key: string): Promise<HeadCheckResult> {
  const res = await signedR2Fetch(cfg, { method: "HEAD", key });
  const sizeHeader = res.headers.get("content-length");
  return {
    exists: res.ok,
    status: res.status,
    size: sizeHeader ? Number(sizeHeader) : null,
    etag: res.headers.get("etag")?.replace(/^"|"$/g, "") ?? null,
    contentType: res.headers.get("content-type"),
  };
}

export async function putR2ObjectS3(
  cfg: InternalConfig,
  key: string,
  fileBytes: Uint8Array,
  contentType: string
): Promise<void> {
  const res = await signedR2Fetch(cfg, {
    method: "PUT",
    key,
    body: fileBytes,
    extraHeaders: {
      "content-type": contentType,
      "cache-control": IMMUTABLE_CACHE_CONTROL,
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`R2 PutObject failed (${res.status}): ${text.slice(0, 300)}`);
  }
}

export async function deleteR2ObjectsS3(cfg: InternalConfig, keys: string[]): Promise<void> {
  // Batch in chunks of 1000 per S3 DeleteObjects spec
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000);
    if (chunk.length === 1) {
      const res = await signedR2Fetch(cfg, { method: "DELETE", key: chunk[0] });
      if (!res.ok && res.status !== 404) {
        const text = await res.text();
        throw new Error(`R2 DeleteObject failed (${res.status}): ${text.slice(0, 300)}`);
      }
      continue;
    }

    const escapeXml = (s: string) =>
      s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
    const body =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<Delete><Quiet>true</Quiet>` +
      chunk.map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`).join("") +
      `</Delete>`;
    const md5 = crypto.createHash("md5").update(body).digest("base64");
    const res = await signedR2Fetch(cfg, {
      method: "POST",
      query: { delete: "" },
      body,
      extraHeaders: {
        "content-type": "application/xml",
        "content-md5": md5,
      },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`R2 DeleteObjects failed (${res.status}): ${text.slice(0, 300)}`);
    }
  }
}

export function splitShellCommand(cmd: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        parts.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * Verify existence of a key via live Worker HEAD request (`https://blog.lwarfield.dev/media/<key>`).
 * Works with zero S3 credentials!
 */
export async function headPublicMedia(
  publicBaseUrl: string,
  key: string
): Promise<HeadCheckResult> {
  const base = publicBaseUrl.replace(/\/?$/, "/");
  const encodedKey = key
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const url = `${base}${encodedKey}`;
  try {
    const res = await fetch(url, { method: "HEAD" });
    const sizeHeader = res.headers.get("content-length");
    return {
      exists: res.ok,
      status: res.status,
      size: sizeHeader ? Number(sizeHeader) : null,
      etag: res.headers.get("etag")?.replace(/^"|"$/g, "") ?? null,
      contentType: res.headers.get("content-type"),
    };
  } catch {
    return { exists: false, status: 0, size: null, etag: null, contentType: null };
  }
}

export async function deleteR2ObjectViaWrangler(cfg: InternalConfig, key: string): Promise<void> {
  const wranglerParts = splitShellCommand(cfg.wranglerCmd);
  const proc = Bun.spawn(
    [...wranglerParts, "r2", "object", "delete", `${cfg.r2Bucket}/${key}`, "--remote"],
    {
      cwd: cfg.blogRoot,
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exit = await proc.exited;
  if (exit !== 0) {
    throw new Error(`wrangler delete failed (exit ${exit}): ${(stderr || stdout).trim()}`);
  }
}

export async function uploadR2ObjectViaWrangler(
  cfg: InternalConfig,
  absFilePath: string,
  key: string,
  contentType?: string
): Promise<void> {
  const wranglerParts = splitShellCommand(cfg.wranglerCmd);
  const args = [
    ...wranglerParts,
    "r2",
    "object",
    "put",
    `${cfg.r2Bucket}/${key}`,
    "--file",
    absFilePath,
    "--remote",
    "--cache-control",
    IMMUTABLE_CACHE_CONTROL,
  ];
  if (contentType) {
    args.push("--content-type", contentType);
  }
  const proc = Bun.spawn(args, {
    cwd: cfg.blogRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exit = await proc.exited;
  if (exit !== 0) {
    throw new Error(`wrangler put failed (exit ${exit}): ${(stderr || stdout).trim()}`);
  }
}

export async function uploadR2Object(
  cfg: InternalConfig,
  opts: {
    absFilePath: string;
    key: string;
    contentType: string;
    allowOverwrite?: boolean;
  }
): Promise<{ method: "s3" | "wrangler"; r2Url: string }> {
  const cleanKey = opts.key.replace(/^\/+/, "");
  if (!cleanKey) throw new Error("R2 key cannot be empty");

  // Immutable key safety check: refuse silent overwrite of an existing key!
  if (!opts.allowOverwrite) {
    const existing =
      cfg.r2AccessKeyId && cfg.r2SecretAccessKey
        ? await headR2ObjectS3(cfg, cleanKey)
        : await headPublicMedia(cfg.r2PublicBaseUrl, cleanKey);
    if (existing.exists) {
      throw new Error(
        `Key "${cleanKey}" already exists in R2 (${existing.size ?? "?"} bytes). Because R2 media uses immutable 1-year caching, upload changed media under a new versioned prefix instead.`
      );
    }
  }

  if (cfg.r2AccessKeyId && cfg.r2SecretAccessKey) {
    const bytes = new Uint8Array(fs.readFileSync(opts.absFilePath));
    await putR2ObjectS3(cfg, cleanKey, bytes, opts.contentType);
    return {
      method: "s3",
      r2Url: `${cfg.r2PublicBaseUrl.replace(/\/?$/, "/")}${cleanKey}`,
    };
  }

  await uploadR2ObjectViaWrangler(cfg, opts.absFilePath, cleanKey, opts.contentType);
  return {
    method: "wrangler",
    r2Url: `${cfg.r2PublicBaseUrl.replace(/\/?$/, "/")}${cleanKey}`,
  };
}

export async function deleteR2Keys(
  cfg: InternalConfig,
  keys: string[]
): Promise<{ deleted: string[]; method: "s3" | "wrangler" }> {
  const cleanKeys = Array.from(new Set(keys.map((k) => k.replace(/^\/+/, "")).filter(Boolean)));
  if (cleanKeys.length === 0) return { deleted: [], method: "wrangler" };

  if (cfg.r2AccessKeyId && cfg.r2SecretAccessKey) {
    await deleteR2ObjectsS3(cfg, cleanKeys);
    return { deleted: cleanKeys, method: "s3" };
  }

  // Fallback to Wrangler CLI (bounded concurrency of 4)
  const queue = [...cleanKeys];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length > 0) {
      const k = queue.shift()!;
      await deleteR2ObjectViaWrangler(cfg, k);
    }
  });
  await Promise.all(workers);
  return { deleted: cleanKeys, method: "wrangler" };
}

export async function uploadDirectoryViaMediaScript(
  cfg: InternalConfig,
  localDirRel: string,
  keyPrefix: string,
  contentType?: string
): Promise<{ stdout: string; stderr: string }> {
  const scriptPath = path.join(cfg.blogRoot, "scripts", "media-upload.py");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`scripts/media-upload.py not found in ${cfg.blogRoot}`);
  }
  const args = ["python3", scriptPath, localDirRel, keyPrefix.replace(/^\/+|\/+$/g, "")];
  if (contentType) {
    args.push("--content-type", contentType);
  }
  const proc = Bun.spawn(args, {
    cwd: cfg.blogRoot,
    env: {
      ...process.env,
      WRANGLER: cfg.wranglerCmd,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exit = await proc.exited;
  if (exit !== 0) {
    throw new Error(`media-upload.py failed (exit ${exit}): ${(stderr || stdout).trim()}`);
  }
  return { stdout, stderr };
}
