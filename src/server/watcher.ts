import fs from "node:fs";
import path from "node:path";
import type { FileWatchEvent } from "../shared/types";

const WATCHED_ROOTS = ["content", "templates", "sass", "scripts"];
const WATCHED_EXTS = new Set([".typ", ".scss", ".sass", ".css", ".ts", ".js", ".json", ".py"]);

/**
 * Watches the blog repository's source directories for external edits (e.g. from AI agents
 * or another editor) and emits debounced `FileWatchEvent` notifications to SSE clients.
 */
export class BlogFileWatcher {
  private watchers: fs.FSWatcher[] = [];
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
  }

  private watchDirectoryTree(dir: string): void {
    // Watch this directory and any existing subdirectories (reliable on Linux even if recursive fails)
    try {
      const watcher = fs.watch(dir, { persistent: false }, (eventType, filename) => {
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
      this.watchers.push(watcher);
    } catch {
      // ignore unwatched dir errors
    }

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
  }
}
