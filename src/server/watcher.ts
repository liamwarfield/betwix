import fs from "node:fs";
import path from "node:path";
import type { FileWatchEvent } from "../shared/types";
import { docPathFromReviewRelPath, REVIEWS_DIR_REL } from "./reviews";

const WATCHED_ROOTS = ["content", "templates", "sass", "scripts"];
const WATCHED_EXTS = new Set([".typ", ".scss", ".sass", ".css", ".ts", ".js", ".json", ".py"]);

/**
 * Watches the blog repository's source directories (and `.betwix/reviews/`) for
 * external edits (e.g. from AI agents or another editor) and emits debounced
 * `FileWatchEvent` notifications to SSE clients.
 */
export class BlogFileWatcher {
  private watchers: fs.FSWatcher[] = [];
  private watchedDirs = new Set<string>();
  private listeners = new Set<(ev: FileWatchEvent) => void>();
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private blogRoot = "";

  subscribe(fn: (ev: FileWatchEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(ev: FileWatchEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // ignore listener failure
      }
    }
  }

  start(blogRoot: string): void {
    this.stop();
    this.blogRoot = path.resolve(blogRoot);

    for (const sub of WATCHED_ROOTS) {
      const absDir = path.join(this.blogRoot, sub);
      if (!fs.existsSync(absDir)) continue;
      this.watchDirectoryTree(absDir);
    }

    this.watchReviewRootLifecycle();
  }

  /**
   * Watch `.betwix/reviews/` even if `.betwix` doesn't exist yet when Betwix boots.
   */
  private watchReviewRootLifecycle(): void {
    const betwixDir = path.join(this.blogRoot, ".betwix");
    const reviewsDir = path.join(this.blogRoot, REVIEWS_DIR_REL);

    // Watch blog root for creation of `.betwix`
    this.addSingleWatcher(this.blogRoot, (_eventType, filename) => {
      if (String(filename ?? "") === ".betwix" && fs.existsSync(betwixDir)) {
        this.watchBetwixDir(betwixDir, reviewsDir);
        if (fs.existsSync(reviewsDir)) {
          this.watchReviewsTree(reviewsDir);
          this.scheduleEmit("__reviews__", { type: "reviews_changed" });
        }
      }
    });

    if (fs.existsSync(betwixDir)) {
      this.watchBetwixDir(betwixDir, reviewsDir);
    }
    if (fs.existsSync(reviewsDir)) {
      this.watchReviewsTree(reviewsDir);
    }
  }

  private watchBetwixDir(betwixDir: string, reviewsDir: string): void {
    this.addSingleWatcher(betwixDir, (_eventType, filename) => {
      if (String(filename ?? "") === "reviews" && fs.existsSync(reviewsDir)) {
        this.watchReviewsTree(reviewsDir);
        this.scheduleEmit("__reviews__", { type: "reviews_changed" });
      }
    });
  }

  private watchReviewsTree(dir: string): void {
    this.addSingleWatcher(dir, (eventType, filename) => {
      if (!filename) return;
      const nameStr = String(filename);
      const abs = path.join(dir, nameStr);
      const rel = path.relative(this.blogRoot, abs).replace(/\\/g, "/");

      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
          this.watchReviewsTree(abs);
          // Scan newly created subdir in case a review file was written inside before the watcher attached
          this.scheduleEmit("__reviews__", { type: "reviews_changed" });
          return;
        }
      } catch {
        // ignore transient stat error
      }

      if (!nameStr.endsWith(".json")) return;
      const docPath = docPathFromReviewRelPath(rel);
      const key = docPath ? `review:${docPath}` : "__reviews__";
      let mtimeMs: number | undefined;
      try {
        if (fs.existsSync(abs)) mtimeMs = fs.statSync(abs).mtimeMs;
      } catch {
        // file may have been deleted
      }
      this.scheduleEmit(key, {
        type: "reviews_changed",
        path: docPath ?? undefined,
        mtimeMs,
      });

      // Keep watching any sibling subdir that may have just appeared
      if (eventType === "rename") {
        this.scanReviewSubdirs(dir);
      }
    });

    this.scanReviewSubdirs(dir);
  }

  private scanReviewSubdirs(dir: string): void {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          this.watchReviewsTree(path.join(dir, entry.name));
        }
      }
    } catch {
      // ignore
    }
  }

  private addSingleWatcher(
    dir: string,
    handler: (eventType: string, filename: string | Buffer | null) => void
  ): void {
    const resolved = path.resolve(dir);
    if (this.watchedDirs.has(resolved)) return;
    try {
      const watcher = fs.watch(resolved, { persistent: false }, handler);
      this.watchedDirs.add(resolved);
      this.watchers.push(watcher);
    } catch {
      // ignore unwatched dir errors
    }
  }

  private watchDirectoryTree(dir: string): void {
    // Watch this directory and any existing subdirectories (reliable on Linux even if recursive fails)
    this.addSingleWatcher(dir, (eventType, filename) => {
      if (!filename) return;
      const nameStr = String(filename);
      if (nameStr.startsWith(".")) return;
      const abs = path.join(dir, nameStr);
      const rel = path.relative(this.blogRoot, abs).replace(/\\/g, "/");

      // If a new subdirectory was created (e.g. content/new-section/), start watching it too
      if (eventType === "rename" && fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        this.watchDirectoryTree(abs);
        this.scheduleEmit("__list__", { type: "files_list_changed" });
        return;
      }

      const ext = path.extname(rel).toLowerCase();
      if (!WATCHED_EXTS.has(ext)) return;

      if (!fs.existsSync(abs)) {
        this.scheduleEmit("__list__", { type: "files_list_changed" });
        return;
      }

      if (eventType === "rename") {
        this.scheduleEmit("__list__", { type: "files_list_changed" });
      }

      let mtimeMs: number | undefined;
      try {
        mtimeMs = fs.statSync(abs).mtimeMs;
      } catch {
        return;
      }
      this.scheduleEmit(rel, { type: "file_changed", path: rel, mtimeMs });
    });

    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          this.watchDirectoryTree(path.join(dir, entry.name));
        }
      }
    } catch {
      // ignore
    }
  }

  private scheduleEmit(key: string, ev: FileWatchEvent): void {
    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      this.debounceTimers.delete(key);
      this.emit(ev);
    }, 120);
    this.debounceTimers.set(key, t);
  }

  stop(): void {
    for (const t of this.debounceTimers.values()) clearTimeout(t);
    this.debounceTimers.clear();
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.watchers = [];
    this.watchedDirs.clear();
  }
}
