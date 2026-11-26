import net from "node:net";
import type { TwylaStatus } from "../shared/types";
import type { InternalConfig } from "./config";

function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

async function findAvailablePort(startPort: number): Promise<number> {
  for (let port = startPort; port < startPort + 40; port++) {
    const available = await new Promise<boolean>((resolve) => {
      const srv = net.createServer();
      srv.once("error", () => resolve(false));
      srv.once("listening", () => {
        srv.close(() => resolve(true));
      });
      srv.listen(port, "127.0.0.1");
    });
    if (available) return port;
  }
  throw new Error("Could not find an available port for twyla serve");
}

export class TwylaManager {
  private proc: Bun.Subprocess | null = null;
  private status: TwylaStatus = {
    running: false,
    port: 1112,
    state: "stopped",
    pagesCount: null,
    assetsCount: null,
    lastBuildText: null,
    errorText: null,
    logs: [],
  };
  private listeners = new Set<(status: TwylaStatus) => void>();

  getStatus(): TwylaStatus {
    return { ...this.status, logs: [...this.status.logs] };
  }

  getOrigin(): string {
    return `http://127.0.0.1:${this.status.port}`;
  }

  subscribe(fn: (status: TwylaStatus) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    const snapshot = this.getStatus();
    for (const fn of this.listeners) {
      try {
        fn(snapshot);
      } catch {
        // ignore listener failure
      }
    }
  }

  private pushLog(line: string): void {
    const clean = stripAnsi(line).trimEnd();
    if (!clean) return;
    this.status.logs.push(clean);
    if (this.status.logs.length > 150) {
      this.status.logs.splice(0, this.status.logs.length - 150);
    }

    // Parse twyla serve status lines:
    //   ✓  ready in 140.2ms (7 pages, 26 assets)
    //   ✓  rebuilt in 35.1ms (7 pages, 26 assets)
    //   ✗  rebuild failed in 12.4ms
    const okMatch = /(?:ready|rebuilt) in ([^\s(]+)\s*\((\d+)\s+pages?,\s*(\d+)\s+assets?\)/i.exec(clean);
    if (okMatch) {
      this.status.state = "ready";
      this.status.lastBuildText = `${okMatch[1]} (${okMatch[2]} pages, ${okMatch[3]} assets)`;
      this.status.pagesCount = Number(okMatch[2]);
      this.status.assetsCount = Number(okMatch[3]);
      this.status.errorText = null;
      this.emit();
      return;
    }

    if (/(?:initial compile|rebuild|setup) failed/i.test(clean)) {
      this.status.state = "error";
      this.status.errorText = clean;
      this.emit();
      return;
    }

    if (this.status.state === "error" && !clean.startsWith("  200 ") && !clean.startsWith("  404 ") && !clean.startsWith("  500 ")) {
      this.status.errorText = this.status.errorText
        ? `${this.status.errorText}\n${clean}`
        : clean;
      this.emit();
    }
  }

  async start(cfg: InternalConfig): Promise<void> {
    await this.stop();
    const port = await findAvailablePort(1112);
    this.status = {
      running: true,
      port,
      state: "starting",
      pagesCount: null,
      assetsCount: null,
      lastBuildText: null,
      errorText: null,
      logs: [`Starting ${cfg.twylaBin} serve --root ${cfg.blogRoot} --host 127.0.0.1 --port ${port}`],
    };
    this.emit();

    const proc = Bun.spawn(
      [cfg.twylaBin, "serve", "--root", cfg.blogRoot, "--host", "127.0.0.1", "--port", String(port)],
      {
        cwd: cfg.blogRoot,
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    this.proc = proc;

    const pump = async (stream: ReadableStream<Uint8Array> | null) => {
      if (!stream) return;
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            this.pushLog(line);
          }
        }
        if (buf.trim()) this.pushLog(buf);
      } catch {
        // stream closed
      }
    };

    void pump(proc.stdout);
    void pump(proc.stderr);

    void proc.exited.then((code) => {
      if (this.proc === proc) {
        this.proc = null;
        this.status.running = false;
        this.status.state = "stopped";
        this.pushLog(`twyla serve exited with code ${code}`);
        this.emit();
      }
    });
  }

  async stop(): Promise<void> {
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.kill();
        await p.exited;
      } catch {
        // ignore
      }
    }
    this.status.running = false;
    this.status.state = "stopped";
  }

  /**
   * Proxy a request to the managed `twyla serve` instance.
   * For HTML responses served under `/preview/...`, inject a tiny helper that
   * supports theme preview overrides & notifies the parent editor on internal link clicks.
   */
  async proxyRequest(targetPath: string, opts?: { isPreviewFrame?: boolean }): Promise<Response> {
    if (!this.status.running) {
      return new Response(
        `<!doctype html><html><body style="font-family:system-ui;padding:2rem;background:#111;color:#ddd">
         <h2>Twyla server is not running</h2><p>Check the Twyla binary path in Settings.</p></body></html>`,
        { status: 503, headers: { "content-type": "text/html; charset=utf-8" } }
      );
    }

    const url = `${this.getOrigin()}${targetPath.startsWith("/") ? targetPath : `/${targetPath}`}`;
    let upstream: Response;
    try {
      upstream = await fetch(url, { redirect: "manual" });
    } catch (err) {
      return new Response(
        `<!doctype html><html><body style="font-family:system-ui;padding:2rem;background:#111;color:#ddd">
         <h2>Waiting for Twyla dev server…</h2><pre>${String(err)}</pre></body></html>`,
        { status: 502, headers: { "content-type": "text/html; charset=utf-8" } }
      );
    }

    const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";

    // SSE passthrough
    if (contentType.includes("text/event-stream")) {
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    }

    if (opts?.isPreviewFrame && contentType.includes("text/html")) {
      let html = await upstream.text();
      // Inject a lightweight bridge script for scroll preservation across Twyla reloads,
      // optional light/dark preview forcing, and notifying parent editor on internal link navigation.
      const bridgeScript = `<script data-betwix-bridge>
(() => {
  const key = "betwix:scroll:" + location.pathname;
  const saved = sessionStorage.getItem(key);
  if (saved) {
    requestAnimationFrame(() => window.scrollTo(0, Number(saved) || 0));
  }
  window.addEventListener("beforeunload", () => {
    try { sessionStorage.setItem(key, String(window.scrollY)); } catch {}
  });
  // Rewrite internal page links inside /preview/ so clicking navigates within /preview/
  document.addEventListener("click", (e) => {
    const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a) return;
    const href = a.getAttribute("href");
    if (!href || href.startsWith("#") || href.startsWith("http://") || href.startsWith("https://") || href.startsWith("mailto:")) return;
    if (href.startsWith("/") && !href.startsWith("/preview/") && !href.startsWith("/assets/")) {
      e.preventDefault();
      window.parent.postMessage({ type: "betwix:navigate", path: href }, "*");
    }
  });
  // Allow parent to set preview appearance override
  const applyScheme = (scheme) => {
    let styleEl = document.getElementById("betwix-scheme-override");
    if (!scheme || scheme === "system") {
      if (styleEl) styleEl.remove();
      return;
    }
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "betwix-scheme-override";
      document.head.appendChild(styleEl);
    }
    if (scheme === "light") {
      styleEl.textContent = ":root{color-scheme:light !important;--page:#f9f9f7 !important;--ink:#1a1a19 !important;--ink-2:#52514e !important;--muted:#898781 !important;--accent:#2a78d6 !important;--border:rgba(11,11,11,0.12) !important;--code-bg:rgba(11,11,11,0.05) !important;}";
    } else if (scheme === "dark") {
      styleEl.textContent = ":root{color-scheme:dark !important;--page:#0d0d0d !important;--ink:#eceae4 !important;--ink-2:#c3c2b7 !important;--muted:#898781 !important;--accent:#3987e5 !important;--border:rgba(255,255,255,0.14) !important;--code-bg:rgba(255,255,255,0.07) !important;}";
    }
  };
  window.addEventListener("message", (ev) => {
    if (ev.data && ev.data.type === "betwix:scheme") applyScheme(ev.data.scheme);
  });
  const params = new URLSearchParams(location.search);
  const initialScheme = params.get("__scheme");
  if (initialScheme) applyScheme(initialScheme);
})();
</script>`;
      if (html.includes("</body>")) {
        html = html.replace("</body>", `${bridgeScript}</body>`);
      } else {
        html += bridgeScript;
      }
      return new Response(html, {
        status: upstream.status,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    const headers = new Headers();
    headers.set("content-type", contentType);
    const cache = upstream.headers.get("cache-control");
    if (cache) headers.set("cache-control", cache);
    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  }
}
