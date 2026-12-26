import fs from "node:fs";
import path from "node:path";
import type { FileWatchEvent } from "../shared/types";
import { docPathFromReviewRelPath, REVIEWS_DIR_REL } from "./reviews";

const WATCHED_ROOTS = ["content", "templates", "sass", "scripts"];
const WATCHED_EXTS = new Set([".typ", ".scss", ".sass", ".css", ".ts", ".js", ".json", ".py"]);

interface WatchedDirEntry {
  watcher: fs.FSWatcher;
  ino: number;
  birthtimeMs: number;
}

/**
 * Watches blog source directories and `.betwix/reviews/` for external edits,
 * emitting debounced `FileWatchEvent` notifications to SSE clients.
 */
export class BlogFileWatcher {
  private watchedDirs = new Map<string, WatchedDirEntry>();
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
      if (fs.existsSync(absDir)) this.watchDirectoryTree(absDir);
    }
    this.watchReviewRootLifecycle();
  }

  private evictDir(dir: string): void {
    const resolved = path.resolve(dir);
    const entry = this.watchedDirs.get(resolved);
    if (!entry) return;
    this.watchedDirs.delete(resolved);
    try {
      entry.watcher.close();
    } catch {
      // ignore
    }
  }

  private pruneDeadSubdirs(parentDir: string): void {
    const base = path.resolve(parentDir);
    const prefix = base + path.sep;
    for (const [dir, entry] of Array.from(this.watchedDirs.entries())) {
      if (dir !== base && !dir.startsWith(prefix)) continue;
      try {
        const st = fs.statSync(dir);
        if (!st.isDirectory() || st.ino !== entry.ino || st.birthtimeMs !== entry.birthtimeMs) {
          this.evictDir(dir);
        }
      } catch {
        this.evictDir(dir);
      }
    }
  }

  private attachDirWatcher(
    dir: string,
    handler: (eventType: string, filename: string | Buffer | null) => void
  ): void {
    const resolved = path.resolve(dir);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
      if (!stat.isDirectory()) return;
    } catch {
      this.evictDir(resolved);
      return;
    }

    const existing = this.watchedDirs.get(resolved);
    if (existing) {
      if (existing.ino === stat.ino && existing.birthtimeMs === stat.birthtimeMs) return;
      this.evictDir(resolved);
    }

    try {
      const watcher = fs.watch(resolved, { persistent: false }, handler);
      watcher.on("error", () => this.evictDir(resolved));
      this.watchedDirs.set(resolved, { watcher, ino: stat.ino, birthtimeMs: stat.birthtimeMs });
    } catch {
      // ignore unwatched dir errors
    }
  }

  private watchReviewRootLifecycle(): void {
    const betwixDir = path.join(this.blogRoot, ".betwix");
    const reviewsDir = path.join(this.blogRoot, REVIEWS_DIR_REL);

    const attachBetwix = () => {
      this.attachDirWatcher(betwixDir, (_ev, name) => {
        if (String(name ?? "") !== "reviews") return;
        this.pruneDeadSubdirs(reviewsDir);
        if (fs.existsSync(reviewsDir)) {
          this.watchReviewsTree(reviewsDir);
          this.scheduleEmit("__reviews__", { type: "reviews_changed" });
        }
      });
    };

    this.attachDirWatcher(this.blogRoot, (_ev, name) => {
      if (String(name ?? "") !== ".betwix") return;
      this.pruneDeadSubdirs(betwixDir);
      if (fs.existsSync(betwixDir)) {
        attachBetwix();
        if (fs.existsSync(reviewsDir)) {
          this.watchReviewsTree(reviewsDir);
          this.scheduleEmit("__reviews__", { type: "reviews_changed" });
        }
      }
    });

    if (fs.existsSync(betwixDir)) attachBetwix();
    if (fs.existsSync(reviewsDir)) this.watchReviewsTree(reviewsDir);
  }

  private watchReviewsTree(dir: string): void {
    const scanSubdirs = () => {
      try {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory() && !e.name.startsWith(".")) this.watchReviewsTree(path.join(dir, e.name));
        }
      } catch {
        // ignore
      }
    };

    this.attachDirWatcher(dir, (eventType, filename) => {
      if (!filename) return;
      const nameStr = String(filename);
      if (nameStr.startsWith(".")) return;
      const abs = path.join(dir, nameStr);
      this.pruneDeadSubdirs(dir);

      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
          this.watchReviewsTree(abs);
          this.scheduleEmit("__reviews__", { type: "reviews_changed" });
          return;
        }
      } catch {
        // ignore
      }

      if (!nameStr.endsWith(".json")) {
        if (eventType === "rename") scanSubdirs();
        return;
      }

      const rel = path.relative(this.blogRoot, abs).replace(/\\/g, "/");
      const docPath = docPathFromReviewRelPath(rel);
      let mtimeMs: number | undefined;
      try {
        if (fs.existsSync(abs)) mtimeMs = fs.statSync(abs).mtimeMs;
      } catch {
        // file deleted
      }
      this.scheduleEmit(docPath ? `review:${docPath}` : "__reviews__", {
        type: "reviews_changed",
        path: docPath ?? undefined,
        mtimeMs,
      });
      if (eventType === "rename") scanSubdirs();
    });

    scanSubdirs();
  }

  private watchDirectoryTree(dir: string): void {
    this.attachDirWatcher(dir, (eventType, filename) => {
      if (!filename) return;
      const nameStr = String(filename);
      if (nameStr.startsWith(".")) return;
      const abs = path.join(dir, nameStr);
      const rel = path.relative(this.blogRoot, abs).replace(/\\/g, "/");
      this.pruneDeadSubdirs(dir);

      if (eventType === "rename" && fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        this.watchDirectoryTree(abs);
        this.scheduleEmit("__list__", { type: "files_list_changed" });
        return;
      }

      if (!WATCHED_EXTS.has(path.extname(rel).toLowerCase())) return;
      if (!fs.existsSync(abs)) {
        this.scheduleEmit("__list__", { type: "files_list_changed" });
        return;
      }
      if (eventType === "rename") this.scheduleEmit("__list__", { type: "files_list_changed" });

      try {
        const mtimeMs = fs.statSync(abs).mtimeMs;
        this.scheduleEmit(rel, { type: "file_changed", path: rel, mtimeMs });
      } catch {
        // ignore
      }
    });

    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory() && !e.name.startsWith(".")) this.watchDirectoryTree(path.join(dir, e.name));
      }
    } catch {
      // ignore
    }
  }

  private scheduleEmit(key: string, ev: FileWatchEvent): void {
    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);
    this.debounceTimers.set(
      key,
      setTimeout(() => {
        this.debounceTimers.delete(key);
        this.emit(ev);
      }, 120)
    );
  }

  stop(): void {
    for (const t of this.debounceTimers.values()) clearTimeout(t);
    this.debounceTimers.clear();
    for (const entry of this.watchedDirs.values()) {
      try {
        entry.watcher.close();
      } catch {
        // ignore
      }
    }
    this.watchedDirs.clear();
  }
}
