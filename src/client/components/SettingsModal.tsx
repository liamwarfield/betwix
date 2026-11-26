import React, { useEffect, useState } from "react";
import { KeyRound, Save, X } from "lucide-react";
import type { PublicConfig } from "../../shared/types";
import { api } from "../api";

interface SettingsModalProps {
  config: PublicConfig;
  onUpdated: (next: PublicConfig) => void;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  config,
  onUpdated,
  onClose,
}) => {
  const [blogRoot, setBlogRoot] = useState(config.blogRoot);
  const [twylaBin, setTwylaBin] = useState(config.twylaBin);
  const [wranglerCmd, setWranglerCmd] = useState(config.wranglerCmd);
  const [r2AccountId, setR2AccountId] = useState(config.r2AccountId);
  const [r2Bucket, setR2Bucket] = useState(config.r2Bucket);
  const [r2PublicBaseUrl, setR2PublicBaseUrl] = useState(config.r2PublicBaseUrl);
  const [r2AccessKeyId, setR2AccessKeyId] = useState("");
  const [r2SecretAccessKey, setR2SecretAccessKey] = useState("");
  const [languageToolUrl, setLanguageToolUrl] = useState(config.languageToolUrl);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setBlogRoot(config.blogRoot);
    setTwylaBin(config.twylaBin);
    setWranglerCmd(config.wranglerCmd);
    setR2AccountId(config.r2AccountId);
    setR2Bucket(config.r2Bucket);
    setR2PublicBaseUrl(config.r2PublicBaseUrl);
    setLanguageToolUrl(config.languageToolUrl);
  }, [config]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErr(null);
    try {
      const next = await api.updateConfig({
        blogRoot,
        twylaBin,
        wranglerCmd,
        r2AccountId,
        r2Bucket,
        r2PublicBaseUrl,
        r2AccessKeyId: r2AccessKeyId || undefined,
        r2SecretAccessKey: r2SecretAccessKey || undefined,
        languageToolUrl,
      });
      onUpdated(next);
      onClose();
    } catch (error) {
      setErr(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const handleClearCreds = async () => {
    setSaving(true);
    try {
      const next = await api.updateConfig({ clearR2Credentials: true });
      onUpdated(next);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={handleSave}>
        <div className="modal-header">
          <h3>Betwix Settings</h3>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          {err && <div className="callout err">{err}</div>}

          <div className="field">
            <label>Blog Repository Path</label>
            <input className="input" value={blogRoot} onChange={(e) => setBlogRoot(e.target.value)} />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <div className="field">
              <label>Twyla Binary</label>
              <input className="input" value={twylaBin} onChange={(e) => setTwylaBin(e.target.value)} />
            </div>
            <div className="field">
              <label>Wrangler Command</label>
              <input
                className="input"
                value={wranglerCmd}
                onChange={(e) => setWranglerCmd(e.target.value)}
              />
            </div>
          </div>

          <hr style={{ border: 0, borderTop: "1px solid var(--border)", width: "100%" }} />

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <KeyRound size={14} /> Cloudflare R2 Configuration
            </strong>
            {config.hasR2S3Credentials && (
              <span className="status-pill ok">
                S3 Token Saved ({config.r2AccessKeyIdPreview})
              </span>
            )}
          </div>

          <div className="callout">
            Wrangler has no object-list command, so adding an R2 S3 API token (Cloudflare Dashboard →
            R2 → Manage R2 API Tokens → Object Read &amp; Write for <code>{r2Bucket}</code>) enables
            live listing of all bucket objects, exact byte sizes, and orphan detection. Saved locally
            in <code>~/.config/betwix/config.json</code> (chmod 600).
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <div className="field">
              <label>Cloudflare Account ID</label>
              <input
                className="input"
                value={r2AccountId}
                onChange={(e) => setR2AccountId(e.target.value)}
              />
            </div>
            <div className="field">
              <label>R2 Bucket Name</label>
              <input className="input" value={r2Bucket} onChange={(e) => setR2Bucket(e.target.value)} />
            </div>
          </div>

          <div className="field">
            <label>Public Media Base URL</label>
            <input
              className="input"
              value={r2PublicBaseUrl}
              onChange={(e) => setR2PublicBaseUrl(e.target.value)}
            />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <div className="field">
              <label>R2 S3 Access Key ID</label>
              <input
                className="input"
                type="password"
                placeholder={config.hasR2S3Credentials ? "(unchanged)" : "Paste Access Key ID"}
                value={r2AccessKeyId}
                onChange={(e) => setR2AccessKeyId(e.target.value)}
              />
            </div>
            <div className="field">
              <label>R2 S3 Secret Access Key</label>
              <input
                className="input"
                type="password"
                placeholder={config.hasR2S3Credentials ? "(unchanged)" : "Paste Secret Access Key"}
                value={r2SecretAccessKey}
                onChange={(e) => setR2SecretAccessKey(e.target.value)}
              />
            </div>
          </div>

          {config.hasR2S3Credentials && (
            <div>
              <button type="button" className="btn btn-sm btn-danger" onClick={handleClearCreds}>
                Remove Stored R2 S3 Credentials
              </button>
            </div>
          )}

          <hr style={{ border: 0, borderTop: "1px solid var(--border)", width: "100%" }} />

          <div className="field">
            <label>Optional LanguageTool API URL</label>
            <input
              className="input"
              placeholder="e.g. http://localhost:8081/v2/check (leave blank for offline Harper only)"
              value={languageToolUrl}
              onChange={(e) => setLanguageToolUrl(e.target.value)}
            />
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            <Save size={13} />
            {saving ? "Saving…" : "Save Settings"}
          </button>
        </div>
      </form>
    </div>
  );
};
