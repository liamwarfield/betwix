import fs from "node:fs";
import path from "node:path";
import type { ConfigUpdatePayload, CreateReviewItemInput } from "../shared/types";
import {
  createBlogPage,
  deleteLocalImageAsset,
  listBlogFiles,
  readBlogFile,
  resolveBlogPath,
  restoreLocalImageAsset,
  saveLocalImageAsset,
  writeBlogFile,
} from "./blog";
import { reflowTypstProse } from "../shared/typstWrap";
import {
  loadConfig,
  loadPersonalDictionary,
  saveConfig,
  toPublicConfig,
} from "./config";
import {
  addWordToDictionary,
  checkTypstGrammar,
  ignoreLintKey,
  removeWordFromDictionary,
} from "./grammar";
import {
  buildMediaInventory,
  clearHeadCache,
  guessContentType,
  saveMediaManifestEntry,
  setHeadCache,
  verifyKeysViaHead,
} from "./media";
import {
  deleteR2Keys,
  uploadDirectoryViaMediaScript,
  uploadR2Object,
} from "./r2";
import { TwylaManager } from "./twyla";
import { BlogFileWatcher } from "./watcher";
import { threeWayMergeText } from "./merge";
import {
  addReviewItems,
  addReviewReply,
  clearResolvedReviews,
  deleteReviewItem,
  getDocumentReviews,
  HttpError,
  listReviewSummaries,
  updateReviewItem,
} from "./reviews";
import {
  commitAndPushBlog,
  getGitStatus,
  pushBlog,
  runBlogDeploy,
  runTwylaBuild,
} from "./workflow";

const PORT = Number(process.env.BETWIX_PORT ?? 4321);
const DIST_DIR = path.resolve(import.meta.dir, "../../dist");
const IS_PROD = process.env.BETWIX_PROD === "1";

const twyla = new TwylaManager();
const fileWatcher = new BlogFileWatcher();

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function errorJson(err: unknown, status = 400): Response {
  const message = err instanceof Error ? err.message : String(err);
  return json({ error: message }, status);
}

async function readJsonBody<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new Error("Invalid JSON request body");
  }
}

async function handleApi(req: Request, url: URL): Promise<Response> {
  const method = req.method;
  const pathname = url.pathname;
  const cfg = loadConfig();

  try {
    // --- Config ---
    if (pathname === "/api/config" && method === "GET") {
      return json(toPublicConfig(cfg));
    }
    if (pathname === "/api/config" && method === "PUT") {
      const prev = loadConfig();
      const body = await readJsonBody<ConfigUpdatePayload>(req);
      const next = saveConfig(body);
      if (prev.blogRoot !== next.blogRoot || prev.twylaBin !== next.twylaBin) {
        void twyla.start(next);
        fileWatcher.start(next.blogRoot);
      }
      clearHeadCache();
      return json(toPublicConfig(next));
    }

    // --- Blog files ---
    if (pathname === "/api/files" && method === "GET") {
      return json({ files: listBlogFiles(cfg) });
    }
    if (pathname === "/api/files/events" && method === "GET") {
      let unsubscribe: (() => void) | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          const send = (data: unknown) => {
            try {
              controller.enqueue(enc.encode(`data: ${JSON.stringify(data)}\n\n`));
            } catch {
              // closed
            }
          };
          controller.enqueue(enc.encode(": connected\n\n"));
          unsubscribe = fileWatcher.subscribe(send);
        },
        cancel() {
          if (unsubscribe) unsubscribe();
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    }
    if (pathname === "/api/file" && method === "GET") {
      const relPath = url.searchParams.get("path");
      if (!relPath) return errorJson("Missing path parameter", 400);
      return json(readBlogFile(cfg, relPath));
    }
    if (pathname === "/api/file" && method === "PUT") {
      const body = await readJsonBody<{
        path: string;
        content: string;
        expectedBaseContent?: string;
        force?: boolean;
      }>(req);
      if (!body.path || typeof body.content !== "string") {
        return errorJson("Missing path or content", 400);
      }
      if (!body.force && typeof body.expectedBaseContent === "string") {
        const abs = resolveBlogPath(cfg, body.path);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const diskContent = fs.readFileSync(abs, "utf8");
          if (diskContent !== body.expectedBaseContent && diskContent !== body.content) {
            return json(
              {
                error: "File was modified on disk since you last loaded or saved it",
                conflict: true,
                disk: readBlogFile(cfg, body.path),
              },
              409
            );
          }
        }
      }
      return json(writeBlogFile(cfg, body.path, body.content));
    }
    if (pathname === "/api/file/merge" && method === "POST") {
      const body = await readJsonBody<{ base: string; ours: string; theirs: string }>(req);
      if (
        typeof body.base !== "string" ||
        typeof body.ours !== "string" ||
        typeof body.theirs !== "string"
      ) {
        return errorJson("Missing base, ours, or theirs content", 400);
      }
      return json(await threeWayMergeText(body));
    }
    if (pathname === "/api/files/create" && method === "POST") {
      const body = await readJsonBody<{
        slug: string;
        title: string;
        kind: "post" | "section";
        description?: string;
        draft?: boolean;
        createAssetDir?: boolean;
      }>(req);
      return json(createBlogPage(cfg, body), 201);
    }
    if (pathname === "/api/wrap-lines" && method === "POST") {
      const body = await readJsonBody<{ content: string; width?: number }>(req);
      const wrapped = reflowTypstProse(body.content, body.width ?? 80);
      return json({ content: wrapped });
    }
    if (pathname === "/api/assets/save" && method === "POST") {
      const form = await req.formData();
      const file = form.get("file");
      const postSlug = String(form.get("postSlug") ?? "").trim();
      const customName = form.get("filename") ? String(form.get("filename")) : undefined;
      if (!(file instanceof Blob)) {
        return errorJson("Missing image file in form data", 400);
      }
      if (!postSlug) {
        return errorJson("Missing postSlug", 400);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const originalName = customName || ("name" in file && typeof file.name === "string" ? file.name : undefined);
      const saved = saveLocalImageAsset(cfg, {
        postSlug,
        bytes,
        originalName,
        contentType: file.type,
      });
      return json({ ok: true, ...saved }, 201);
    }
    if (pathname === "/api/assets/local" && method === "DELETE") {
      const body = await readJsonBody<{ localPath: string }>(req);
      if (!body.localPath) return errorJson("Missing localPath", 400);
      const res = deleteLocalImageAsset(cfg, body.localPath);
      return json({ ok: true, ...res });
    }
    if (pathname === "/api/assets/restore" && method === "POST") {
      const form = await req.formData();
      const file = form.get("file");
      const localPath = String(form.get("localPath") ?? "").trim();
      if (!(file instanceof Blob) || !localPath) {
        return errorJson("Missing file or localPath", 400);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const res = restoreLocalImageAsset(cfg, localPath, bytes);
      return json({ ok: true, ...res });
    }

    // --- Agent Reviews (Comments & Suggested Changes) ---
    if (pathname === "/api/reviews/summary" && method === "GET") {
      return json({ summaries: listReviewSummaries(cfg) });
    }
    if (pathname === "/api/reviews" && method === "GET") {
      const relPath = url.searchParams.get("path");
      if (!relPath) return errorJson("Missing path parameter", 400);
      return json(getDocumentReviews(cfg, relPath));
    }
    if (pathname === "/api/reviews" && method === "POST") {
      const body = await readJsonBody<Record<string, unknown>>(req);
      if (typeof body.path !== "string" || !body.path) return errorJson("Missing path", 400);
      const list = Array.isArray(body.items)
        ? (body.items as CreateReviewItemInput[])
        : body.item
          ? [body.item as CreateReviewItemInput]
          : [];
      if (list.length === 0) return errorJson("Missing item or items array", 400);
      return json(addReviewItems(cfg, body.path, list), 201);
    }
    if (pathname === "/api/reviews/item" && method === "PATCH") {
      const body = await readJsonBody<Record<string, unknown>>(req);
      if (typeof body.path !== "string" || !body.path || typeof body.id !== "string" || !body.id) {
        return errorJson("Missing path or id", 400);
      }
      return json(updateReviewItem(cfg, body.path, body.id, body));
    }
    if (pathname === "/api/reviews/reply" && method === "POST") {
      const body = await readJsonBody<Record<string, unknown>>(req);
      if (
        typeof body.path !== "string" ||
        !body.path ||
        typeof body.id !== "string" ||
        !body.id ||
        typeof body.text !== "string"
      ) {
        return errorJson("Missing path, id, or text", 400);
      }
      return json(
        addReviewReply(cfg, body.path, body.id, {
          author: typeof body.author === "string" ? body.author : undefined,
          text: body.text,
        })
      );
    }
    if (pathname === "/api/reviews/item" && method === "DELETE") {
      const body = await readJsonBody<Record<string, unknown>>(req);
      if (typeof body.path !== "string" || !body.path || typeof body.id !== "string" || !body.id) {
        return errorJson("Missing path or id", 400);
      }
      return json(deleteReviewItem(cfg, body.path, body.id));
    }
    if (pathname === "/api/reviews/clear-resolved" && method === "POST") {
      const body = await readJsonBody<Record<string, unknown>>(req);
      if (typeof body.path !== "string" || !body.path) return errorJson("Missing path", 400);
      return json(clearResolvedReviews(cfg, body.path));
    }

    // --- Grammar & Spellcheck ---
    if (pathname === "/api/grammar/check" && method === "POST") {
      const body = await readJsonBody<{ content: string; path?: string }>(req);
      const result = await checkTypstGrammar(cfg, body.content, body.path);
      return json(result);
    }
    if (pathname === "/api/grammar/dictionary" && method === "GET") {
      return json({ words: loadPersonalDictionary() });
    }
    if (pathname === "/api/grammar/dictionary" && method === "POST") {
      const body = await readJsonBody<{ word: string }>(req);
      const words = await addWordToDictionary(body.word);
      return json({ words });
    }
    if (pathname === "/api/grammar/dictionary" && method === "DELETE") {
      const body = await readJsonBody<{ word: string }>(req);
      const words = await removeWordFromDictionary(body.word);
      return json({ words });
    }
    if (pathname === "/api/grammar/ignore" && method === "POST") {
      const body = await readJsonBody<{ problemText: string; message: string }>(req);
      ignoreLintKey(`${body.problemText.toLowerCase()}::${body.message}`);
      return json({ ok: true });
    }

    // --- Twyla status & live events ---
    if (pathname === "/api/twyla/status" && method === "GET") {
      return json(twyla.getStatus());
    }
    if (pathname === "/api/twyla/restart" && method === "POST") {
      await twyla.start(cfg);
      return json(twyla.getStatus());
    }
    if (pathname === "/api/twyla/events" && method === "GET") {
      let unsubscribe: (() => void) | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          const send = (data: unknown) => {
            try {
              controller.enqueue(enc.encode(`data: ${JSON.stringify(data)}\n\n`));
            } catch {
              // closed
            }
          };
          send(twyla.getStatus());
          unsubscribe = twyla.subscribe(send);
        },
        cancel() {
          if (unsubscribe) unsubscribe();
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    }

    // --- Media & Cloudflare R2 ---
    if (pathname === "/api/media" && method === "GET") {
      const verifySample = url.searchParams.get("verifySample") === "1";
      const inventory = await buildMediaInventory(cfg, { verifySampleHeads: verifySample });
      return json(inventory);
    }
    if (pathname === "/api/media/verify-head" && method === "POST") {
      const body = await readJsonBody<{ keys: string[] }>(req);
      const results = await verifyKeysViaHead(cfg, body.keys ?? []);
      return json({ results });
    }
    if (pathname === "/api/media/upload" && method === "POST") {
      const body = await readJsonBody<{
        localPath: string;
        r2Key: string;
        contentType?: string;
        recordInManifest?: boolean;
      }>(req);
      const absFile = resolveBlogPath(cfg, body.localPath);
      if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
        return errorJson(`Local file not found: ${body.localPath}`, 404);
      }
      const contentType = body.contentType || guessContentType(absFile);
      const result = await uploadR2Object(cfg, {
        absFilePath: absFile,
        key: body.r2Key,
        contentType,
      });
      const stat = fs.statSync(absFile);
      setHeadCache(body.r2Key.replace(/^\/+/, ""), {
        exists: true,
        status: 200,
        size: stat.size,
        etag: null,
        contentType,
      });
      if (body.recordInManifest !== false) {
        saveMediaManifestEntry(cfg.blogRoot, body.localPath, body.r2Key);
      }
      return json({ ok: true, ...result, key: body.r2Key.replace(/^\/+/, "") });
    }
    if (pathname === "/api/media/upload-dir" && method === "POST") {
      const body = await readJsonBody<{
        localDir: string;
        keyPrefix: string;
        contentType?: string;
      }>(req);
      resolveBlogPath(cfg, body.localDir); // safety check
      const out = await uploadDirectoryViaMediaScript(
        cfg,
        body.localDir,
        body.keyPrefix,
        body.contentType
      );
      clearHeadCache();
      return json({ ok: true, ...out });
    }
    if (pathname === "/api/media/delete" && method === "POST") {
      const body = await readJsonBody<{ keys: string[] }>(req);
      if (!Array.isArray(body.keys) || body.keys.length === 0) {
        return errorJson("No R2 keys provided", 400);
      }
      const res = await deleteR2Keys(cfg, body.keys);
      for (const k of res.deleted) {
        setHeadCache(k, { exists: false, status: 404, size: null, etag: null, contentType: null });
      }
      return json({ ok: true, ...res });
    }

    // --- Git & Deploy Workflow ---
    if (pathname === "/api/workflow/git" && method === "GET") {
      return json(await getGitStatus(cfg));
    }
    if (pathname === "/api/workflow/commit" && method === "POST") {
      const body = await readJsonBody<{ message: string; push?: boolean }>(req);
      return json(await commitAndPushBlog(cfg, body));
    }
    if (pathname === "/api/workflow/push" && method === "POST") {
      return json(await pushBlog(cfg));
    }
    if (pathname === "/api/workflow/build" && method === "POST") {
      const body = await readJsonBody<{ baseUrl?: string }>(req).catch(() => ({ baseUrl: undefined }));
      return json(await runTwylaBuild(cfg, body.baseUrl));
    }
    if (pathname === "/api/workflow/deploy" && method === "POST") {
      const body = await readJsonBody<{ target?: "staging" | "production" }>(req).catch(() => ({
        target: "production" as const,
      }));
      const target = body.target === "staging" ? "staging" : "production";
      return json(await runBlogDeploy(cfg, target));
    }

    return errorJson(`Not found: ${method} ${pathname}`, 404);
  } catch (err) {
    if (err instanceof HttpError) {
      return errorJson(err.message, err.status);
    }
    return errorJson(err, 500);
  }
}

function serveLocalBlogAsset(url: URL): Response {
  const cfg = loadConfig();
  const rel = decodeURIComponent(url.pathname.slice("/local-asset/".length));
  if (!rel.startsWith("assets/")) {
    return new Response("Forbidden", { status: 403 });
  }
  try {
    const abs = resolveBlogPath(cfg, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return new Response("Not Found", { status: 404 });
    }
    return new Response(Bun.file(abs), {
      headers: {
        "content-type": guessContentType(abs),
        "cache-control": "no-cache",
      },
    });
  } catch {
    return new Response("Not Found", { status: 404 });
  }
}

function serveProdStatic(pathname: string): Response {
  if (!fs.existsSync(DIST_DIR)) {
    return new Response(
      "Betwix frontend not built yet. Run `bun run build` or use `bun run dev`.",
      { status: 404 }
    );
  }
  const candidate = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const abs = path.resolve(DIST_DIR, candidate);
  if (abs.startsWith(DIST_DIR) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
    return new Response(Bun.file(abs));
  }
  return new Response(Bun.file(path.join(DIST_DIR, "index.html")));
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  fileWatcher.start(cfg.blogRoot);
  await twyla.start(cfg);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: PORT,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      if (pathname.startsWith("/api/")) {
        return handleApi(req, url);
      }
      if (pathname.startsWith("/local-asset/")) {
        return serveLocalBlogAsset(url);
      }
      if (pathname === "/preview" || pathname.startsWith("/preview/")) {
        const subPath = pathname.slice("/preview".length) || "/";
        return twyla.proxyRequest(`${subPath}${url.search}`, { isPreviewFrame: true });
      }
      if (pathname.startsWith("/__twyla/") || pathname.startsWith("/assets/")) {
        return twyla.proxyRequest(`${pathname}${url.search}`);
      }
      if (IS_PROD || fs.existsSync(DIST_DIR)) {
        return serveProdStatic(pathname);
      }
      return new Response("Betwix API server running. Open Vite dev server at http://127.0.0.1:5173", {
        status: 200,
      });
    },
  });

  console.log(`Betwix server listening on http://${server.hostname}:${server.port}`);
  console.log(`Blog root: ${cfg.blogRoot}`);
  console.log(`Twyla dev server: ${twyla.getOrigin()}`);

  const shutdown = async () => {
    fileWatcher.stop();
    await twyla.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Failed to start Betwix server:", err);
  process.exit(1);
});
