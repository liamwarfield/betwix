import React, { useEffect, useRef, useState } from "react";
import {
  ExternalLink,
  Monitor,
  Moon,
  RefreshCw,
  Smartphone,
  Sun,
  Tablet,
} from "lucide-react";
import type { TwylaStatus } from "../../shared/types";

type ViewportMode = "fill" | "sidenotes" | "article" | "mobile";
type SchemeMode = "system" | "light" | "dark";

interface PreviewPaneProps {
  previewUrl: string | null;
  twylaStatus: TwylaStatus;
  onNavigateFromPreview: (blogPath: string) => void;
  onRestartTwyla: () => void;
}

export const PreviewPane: React.FC<PreviewPaneProps> = ({
  previewUrl,
  twylaStatus,
  onNavigateFromPreview,
  onRestartTwyla,
}) => {
  const [viewport, setViewport] = useState<ViewportMode>("fill");
  const [scheme, setScheme] = useState<SchemeMode>("system");
  const [reloadNonce, setReloadNonce] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageWidth, setStageWidth] = useState(800);

  // Observe available stage width so "Sidenotes (1280px)" scales gracefully inside a split pane
  useEffect(() => {
    if (!stageRef.current) return;
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        setStageWidth(e.contentRect.width);
      }
    });
    ro.observe(stageRef.current);
    return () => ro.disconnect();
  }, []);

  // Listen for internal link navigation messages posted by the iframe bridge
  useEffect(() => {
    const handler = (ev: MessageEvent) => {
      if (ev.data && ev.data.type === "betwix:navigate" && typeof ev.data.path === "string") {
        onNavigateFromPreview(ev.data.path);
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [onNavigateFromPreview]);

  // Sync light/dark override into iframe
  useEffect(() => {
    try {
      iframeRef.current?.contentWindow?.postMessage({ type: "betwix:scheme", scheme }, "*");
    } catch {
      // ignore
    }
  }, [scheme]);

  const effectivePath = previewUrl ?? "/";
  const src = `/preview${effectivePath}${effectivePath.includes("?") ? "&" : "?"}__scheme=${scheme}&__r=${reloadNonce}`;

  const targetWidth =
    viewport === "sidenotes" ? 1280 : viewport === "article" ? 800 : viewport === "mobile" ? 390 : null;
  const availWidth = Math.max(300, stageWidth - 28);
  const scale = targetWidth && targetWidth > availWidth ? availWidth / targetWidth : 1;

  return (
    <div className="preview-body">
      <div className="pane-toolbar" style={{ background: "var(--bg-1)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            className={`btn btn-sm ${viewport === "fill" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setViewport("fill")}
            title="Fill pane width"
          >
            Fill
          </button>
          <button
            className={`btn btn-sm ${viewport === "sidenotes" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setViewport("sidenotes")}
            title="1280px wide desktop (shows floating margin sidenotes)"
          >
            <Monitor size={12} />
            Sidenotes
          </button>
          <button
            className={`btn btn-sm ${viewport === "article" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setViewport("article")}
            title="800px tablet/narrow (shows bottom footnotes)"
          >
            <Tablet size={12} />
            800px
          </button>
          <button
            className={`btn btn-sm ${viewport === "mobile" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setViewport("mobile")}
            title="390px mobile viewport"
          >
            <Smartphone size={12} />
            Mobile
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            className={`btn btn-sm btn-icon ${scheme === "light" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setScheme(scheme === "light" ? "system" : "light")}
            title="Force light preview"
          >
            <Sun size={13} />
          </button>
          <button
            className={`btn btn-sm btn-icon ${scheme === "dark" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setScheme(scheme === "dark" ? "system" : "dark")}
            title="Force dark preview"
          >
            <Moon size={13} />
          </button>
          <button
            className="btn btn-sm btn-icon btn-ghost"
            onClick={() => setReloadNonce((n) => n + 1)}
            title="Reload preview"
          >
            <RefreshCw size={13} />
          </button>
          <a
            className="btn btn-sm btn-icon btn-ghost"
            href={`http://127.0.0.1:${twylaStatus.port}${effectivePath}`}
            target="_blank"
            rel="noreferrer"
            title="Open directly in Twyla dev server"
          >
            <ExternalLink size={13} />
          </a>
        </div>
      </div>

      {twylaStatus.state === "error" && twylaStatus.errorText && (
        <div className="preview-error-banner">
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
            <strong>Twyla compile error</strong>
            <button className="btn btn-sm" onClick={onRestartTwyla}>
              Restart twyla serve
            </button>
          </div>
          {twylaStatus.errorText}
        </div>
      )}

      <div
        ref={stageRef}
        className={`preview-stage ${targetWidth ? "framed" : ""}`}
      >
        <div
          className="preview-frame-wrap"
          style={
            targetWidth
              ? {
                  width: targetWidth,
                  transform: scale < 1 ? `scale(${scale})` : undefined,
                  transformOrigin: "top center",
                  height: scale < 1 ? `${100 / scale}%` : "100%",
                  flexShrink: 0,
                }
              : undefined
          }
        >
          <iframe
            ref={iframeRef}
            className="preview-iframe"
            src={src}
            title="Twyla Live Preview"
          />
        </div>
      </div>
    </div>
  );
};
