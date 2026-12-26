<img src="assets/icon.svg" width="64" height="64" alt="">

# Betwix

A local editorial studio for Liam's [Twyla](https://github.com/samsartor/twyla) Typst blog (`/home/liamwarfield/repos/blog`) and Cloudflare R2 media bucket (`blog-media`).

## Features

- **Typst Editor (CodeMirror 6)** — Custom Typst syntax highlighting, subtle 80-column guide, quick-insert chips for the blog's components (`#link`, `#footnote`, `#image`, `#image-compare`, `#carousel`, `#html.blockquote`), draft toggle, and undoable 80-column prose wrapping via `wrap-lines.py`.
- **Live Twyla Page Preview** — Runs and proxies `twyla serve` with automatic hot reload, scroll preservation, light/dark preview forcing, click-to-navigate syncing, and viewport presets tailored to the blog's breakpoints (**Sidenotes 1280px**, **800px**, **Mobile 390px**, **Fill**).
- **Offline Typst-Aware Grammar & Spell Check** — Powered by [Harper](https://writewithharper.com) (`harper.js` native Typst mode) plus an optional LanguageTool endpoint. Shows inline underlines and a **Proofread** panel with **individual per-fix Accept / Dismiss / Add-to-dictionary** controls (never auto-rewriting prose).
- **Google Docs-Style Agent Reviews & Suggested Changes** — Lets AI agents leave document-level feedback, anchored margin comments, and inline suggested edits (with optional alternatives) in `.betwix/reviews/<doc-path>.json` or via `/api/reviews`. Betwix watches review files live, renders inline comment highlights and word-diff suggestion previews in CodeMirror (with hover actions), and provides a **Reviews** panel for individual Accept / Reject / Resolve / Reply workflows (all accepted edits are undoable with `Ctrl+Z`).
- **Cloudflare R2 Media Dashboard** — Reconciles local `assets/**`, `.typ` media references, `clips.json` + `/media/` prefixes, and the `blog-media` R2 bucket:
  - Clearly distinguishes **In R2 + Local**, **In R2 Only**, **Local Only (Not in R2)**, **Missing in R2**, and **Orphaned in R2**.
  - **Upload to R2** with immutable cache headers (`public, max-age=31536000, immutable`) and overwrite protection, pre-filled with `<post-slug>/<version>/<subdir>/<file>`.
  - **Remove from R2** (single or batch) via R2 S3 API or `wrangler r2 object delete --remote`, with an explicit confirmation reminding about the 1-year immutable cache header.
  - Works immediately via Wrangler + live Worker `HEAD` checks; add an R2 S3 API token in **Settings** (`~/.config/betwix/config.json`, `chmod 600`) for instant full-bucket `ListObjectsV2` listing and orphan detection.
- **Blog Workflows** — Create new posts/sections with boilerplate, view git status/diff, commit & push directly to `main`, run `twyla build`, and deploy via `wrangler deploy --env production`. Production deploys also generate `/rss.xml` from the non-draft posts and the favorites page (temporary, until twyla generates feeds itself).

## Running

```bash
# Development (hot-reloading Vite UI on :5173 + Bun server on :4321)
bun run dev

# Production (single server on http://127.0.0.1:4321)
bun run build
bun run start
```
