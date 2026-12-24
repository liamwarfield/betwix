// TEMPORARY: twyla is getting native feed generation. Once it ships, delete this
// file, its tests, and the two call sites in `runBlogDeploy` (workflow.ts).
import fs from "node:fs";
import path from "node:path";
import { listBlogFiles } from "./blog";
import type { InternalConfig } from "./config";

/** Slugs of non-post pages to include. They get added to over time, so are dated by last update. */
const EXTRA_PAGES = new Set(["favorites"]);

function feedPath(cfg: InternalConfig): string {
  return path.join(cfg.blogRoot, "public", "rss.xml");
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Last commit touching the file, or its mtime if it has uncommitted edits (or no history). */
function lastUpdated(cfg: InternalConfig, relPath: string): Date {
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args, "--", relPath], { cwd: cfg.blogRoot }).stdout.toString().trim();
  const committed = git("log", "-1", "--format=%aI");
  if (committed && !git("status", "--porcelain")) return new Date(committed);
  return fs.statSync(path.join(cfg.blogRoot, relPath)).mtime;
}

/** Posts only declare a day; noon UTC keeps it the same day in US timezones. */
function postDate(date: string | null): Date | null {
  return date ? new Date(`${date}T12:00:00Z`) : null;
}

/** Whether twyla rendered the page as a draft (banner from the blog's templates/page.typ). */
function isBuiltAsDraft(cfg: InternalConfig, urlPath: string): boolean {
  const file = urlPath.endsWith("/") ? `${urlPath}index.html` : urlPath;
  const html = fs.readFileSync(path.join(cfg.blogRoot, "public", file), "utf8");
  return html.includes('class="draft-banner"');
}

/** `twyla build` never cleans public/, so drop the feed left by an earlier deploy. */
export function removeStaleRssFeed(cfg: InternalConfig): void {
  fs.rmSync(feedPath(cfg), { force: true });
}

/**
 * Write public/rss.xml for the published posts and EXTRA_PAGES, newest first. Run after `twyla build`.
 * Leaves the feed alone if the build already produced one. Returns a log line.
 */
export function writeRssFeed(cfg: InternalConfig, baseUrl: string): string {
  const outPath = feedPath(cfg);
  if (fs.existsSync(outPath)) {
    return "twyla generated its own rss.xml; betwix's temporary feed can be removed";
  }

  const files = listBlogFiles(cfg);
  const home = files.find((f) => f.category === "home")?.meta;

  // The home page's post list plus EXTRA_PAGES. Drafts are checked in the built page
  // as well as the source, since our regex parser can't evaluate Typst expressions.
  const posts = files
    .filter((f) => f.meta.kind === "post" || EXTRA_PAGES.has(f.slug))
    .filter((f) => !f.meta.draft && f.previewUrl)
    .map((f) => ({
      ...f.meta,
      date: EXTRA_PAGES.has(f.slug) ? lastUpdated(cfg, f.path) : postDate(f.meta.date),
      slug: f.slug,
      urlPath: f.previewUrl!,
    }))
    .filter((p) => !isBuiltAsDraft(cfg, p.urlPath))
    .sort((a, b) => (b.date?.getTime() ?? 0) - (a.date?.getTime() ?? 0));

  const items = posts.map((p) => {
    const url = escapeXml(baseUrl + p.urlPath);
    return [
      "    <item>",
      `      <title>${escapeXml(p.title ?? p.slug)}</title>`,
      `      <link>${url}</link>`,
      `      <guid>${url}</guid>`,
      p.date && `      <pubDate>${p.date.toUTCString()}</pubDate>`,
      p.description && `      <description>${escapeXml(p.description)}</description>`,
      "    </item>",
    ]
      .filter(Boolean)
      .join("\n");
  });

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    "  <channel>",
    `    <title>${escapeXml(home?.title ?? baseUrl)}</title>`,
    `    <link>${escapeXml(baseUrl)}/</link>`,
    `    <description>${escapeXml(home?.description ?? "")}</description>`,
    "    <language>en</language>",
    `    <atom:link href="${escapeXml(baseUrl)}/rss.xml" rel="self" type="application/rss+xml"/>`,
    ...items,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");
  fs.writeFileSync(outPath, xml, "utf8");
  return `Wrote public/rss.xml with ${posts.length} item(s): ${posts.map((p) => p.slug).join(", ")}`;
}
