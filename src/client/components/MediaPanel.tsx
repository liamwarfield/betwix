import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudOff,
  Copy,
  FileAudio,
  FileCode2,
  FileVideo,
  Film,
  HardDrive,
  Image as ImageIcon,
  Play,
  RefreshCw,
  Settings,
  Square,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { MediaInventory, MediaItem, MediaKind, MediaStatus } from "../../shared/types";
import { api } from "../api";

interface MediaPanelProps {
  inventory: MediaInventory | null;
  loading: boolean;
  currentPostSlug: string | null;
  onRefresh: () => void;
  onOpenSettings: () => void;
  onInsertSnippet: (snippet: string) => void;
  onToast: (msg: string) => void;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes === undefined) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function statusMeta(status: MediaStatus): { label: string; cls: string } {
  switch (status) {
    case "in_r2_and_local":
      return { label: "In R2 + Local", cls: "ok" };
    case "in_r2_only":
      return { label: "In R2 Only", cls: "info" };
    case "local_only":
      return { label: "Local Only (Not in R2)", cls: "warn" };
    case "expected_missing_in_r2":
      return { label: "Missing in R2", cls: "err" };
    case "orphaned_in_r2":
      return { label: "Orphaned in R2", cls: "purple" };
  }
}

function suggestR2Key(item: MediaItem): string {
  if (item.r2Key) return item.r2Key;
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const cleanLocal = (item.localPath ?? item.name).replace(/^assets\//, "");
  const segs = cleanLocal.split("/");
  if (segs.length >= 2 && segs[0] === item.postSlug) {
    const rest = segs.slice(1).join("/");
    return `${item.postSlug}/v-${stamp}/${rest}`;
  }
  return `${item.postSlug}/v-${stamp}/${item.name}`;
}

export const MediaPanel: React.FC<MediaPanelProps> = ({
  inventory,
  loading,
  currentPostSlug,
  onRefresh,
  onOpenSettings,
  onInsertSnippet,
  onToast,
}) => {
  const [scope, setScope] = useState<"post" | "all">("all");
  const [statusFilter, setStatusFilter] = useState<
    "all" | "not_in_r2" | "in_r2" | "missing" | "orphaned"
  >("all");
  const [kindFilter, setKindFilter] = useState<"all" | MediaKind>("all");
  const [search, setSearch] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [groupLimits, setGroupLimits] = useState<Record<string, number>>({});
  const [selectedR2Keys, setSelectedR2Keys] = useState<Set<string>>(new Set());
  const [playingUrl, setPlayingUrl] = useState<string | null>(null);
  const [verifyingGroup, setVerifyingGroup] = useState<string | null>(null);

  // Upload modal state
  const [uploadTarget, setUploadTarget] = useState<MediaItem | null>(null);
  const [uploadKey, setUploadKey] = useState("");
  const [recordManifest, setRecordManifest] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadErr, setUploadErr] = useState<string | null>(null);

  // Delete modal state
  const [deleteKeys, setDeleteKeys] = useState<string[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteErr, setDeleteErr] = useState<string | null>(null);

  const filteredItems = useMemo(() => {
    if (!inventory) return [];
    const q = search.trim().toLowerCase();
    return inventory.items.filter((item) => {
      if (scope === "post" && currentPostSlug && currentPostSlug !== "home") {
        if (item.postSlug !== currentPostSlug) return false;
      }
      if (statusFilter === "not_in_r2" && item.status !== "local_only") return false;
      if (
        statusFilter === "in_r2" &&
        item.status !== "in_r2_and_local" &&
        item.status !== "in_r2_only"
      ) {
        return false;
      }
      if (statusFilter === "missing" && item.status !== "expected_missing_in_r2") return false;
      if (statusFilter === "orphaned" && item.status !== "orphaned_in_r2") return false;
      if (kindFilter !== "all" && item.mediaKind !== kindFilter) return false;
      if (q) {
        const hay = `${item.name} ${item.localPath ?? ""} ${item.r2Key ?? ""} ${item.postSlug}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [inventory, scope, currentPostSlug, statusFilter, kindFilter, search]);

  const grouped = useMemo(() => {
    const map = new Map<string, MediaItem[]>();
    for (const item of filteredItems) {
      const list = map.get(item.groupKey) ?? [];
      list.push(item);
      map.set(item.groupKey, list);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [filteredItems]);

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleSelectKey = (r2Key: string) => {
    setSelectedR2Keys((prev) => {
      const next = new Set(prev);
      if (next.has(r2Key)) next.delete(r2Key);
      else next.add(r2Key);
      return next;
    });
  };

  const handleVerifyGroup = async (groupKey: string, items: MediaItem[]) => {
    const keys = items.map((i) => i.r2Key).filter((k): k is string => Boolean(k));
    if (keys.length === 0) return;
    setVerifyingGroup(groupKey);
    try {
      const batch = keys.slice(0, 100);
      await api.verifyMediaHead(batch);
      onToast(
        keys.length > 100
          ? `Verified first 100 of ${keys.length} objects via Worker HEAD`
          : `Verified ${batch.length} object(s) via Worker HEAD`
      );
      onRefresh();
    } catch (err) {
      onToast(`HEAD verify failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setVerifyingGroup(null);
    }
  };

  const openUploadModal = (item: MediaItem) => {
    setUploadTarget(item);
    setUploadKey(suggestR2Key(item));
    setRecordManifest(true);
    setUploadErr(null);
  };

  const handleUploadConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uploadTarget?.localPath) return;
    setUploading(true);
    setUploadErr(null);
    try {
      const res = await api.uploadMediaToR2({
        localPath: uploadTarget.localPath,
        r2Key: uploadKey.trim(),
        contentType: uploadTarget.contentType,
        recordInManifest: recordManifest,
      });
      onToast(`Uploaded to R2 (${res.method}): ${res.key}`);
      setUploadTarget(null);
      onRefresh();
    } catch (err) {
      setUploadErr(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteKeys || deleteKeys.length === 0) return;
    setDeleting(true);
    setDeleteErr(null);
    try {
      const res = await api.deleteMediaFromR2(deleteKeys);
      onToast(`Removed ${res.deleted.length} object(s) from R2 (${res.method})`);
      setSelectedR2Keys((prev) => {
        const next = new Set(prev);
        for (const k of res.deleted) next.delete(k);
        return next;
      });
      setDeleteKeys(null);
      onRefresh();
    } catch (err) {
      setDeleteErr(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  const copyText = (text: string, label: string) => {
    navigator.clipboard.writeText(text).then(
      () => onToast(`Copied ${label}`),
      () => onToast("Clipboard unavailable")
    );
  };

  const inR2Total =
    (inventory?.stats.inR2AndLocal ?? 0) + (inventory?.stats.inR2Only ?? 0);

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div className="pane-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            className={`btn btn-sm ${scope === "all" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setScope("all")}
          >
            All Blog
          </button>
          <button
            className={`btn btn-sm ${scope === "post" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setScope("post")}
            disabled={!currentPostSlug || currentPostSlug === "home"}
            title="Show only media for the currently open post"
          >
            This Post{currentPostSlug && currentPostSlug !== "home" ? ` (${currentPostSlug})` : ""}
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {selectedR2Keys.size > 0 && (
            <button
              className="btn btn-sm btn-danger"
              onClick={() => {
                setDeleteErr(null);
                setDeleteKeys([...selectedR2Keys]);
              }}
            >
              <Trash2 size={12} />
              Delete {selectedR2Keys.size} from R2
            </button>
          )}
          <button className="btn btn-sm" onClick={onRefresh} disabled={loading}>
            <RefreshCw size={12} />
            {loading ? "Scanning…" : "Rescan"}
          </button>
        </div>
      </div>

      <div className="panel-scroll">
        {/* R2 Connection Status Banner */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "8px 10px",
            borderRadius: 8,
            border: "1px solid var(--border)",
            background: "var(--bg-2)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            {inventory?.r2Mode === "s3" ? (
              <Cloud size={15} style={{ color: "var(--green)", flexShrink: 0 }} />
            ) : (
              <CloudOff size={15} style={{ color: "var(--amber)", flexShrink: 0 }} />
            )}
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 12, fontWeight: 600 }}>
                Bucket: <span style={{ fontFamily: "var(--font-mono)" }}>{inventory?.bucket ?? "blog-media"}</span>{" "}
                <span
                  className={`status-pill ${inventory?.r2Mode === "s3" ? "ok" : "warn"}`}
                  style={{ marginLeft: 4 }}
                >
                  {inventory?.r2Mode === "s3" ? "Live S3 Listing" : "Wrangler + Worker HEAD"}
                </span>
              </div>
              <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 2 }}>
                {inventory?.r2Mode === "s3"
                  ? `Full bucket inventory synced (${formatBytes(inventory.stats.totalR2Bytes)} in R2).`
                  : "Upload & Delete work via Wrangler. Add an R2 S3 API token in Settings for full bucket listing & orphan detection."}
              </div>
            </div>
          </div>
          <button className="btn btn-sm" onClick={onOpenSettings}>
            <Settings size={12} />
            R2 Config
          </button>
        </div>

        {inventory?.r2Error && (
          <div className="callout err">
            <strong>R2 S3 error:</strong> {inventory.r2Error}
          </div>
        )}

        {/* Summary Filter Cards */}
        <div className="stats-grid">
          <button
            className={`stat-card ${statusFilter === "in_r2" ? "active" : ""}`}
            onClick={() => setStatusFilter(statusFilter === "in_r2" ? "all" : "in_r2")}
          >
            <span className="stat-num" style={{ color: "var(--green)" }}>
              {inR2Total.toLocaleString()}
            </span>
            <span className="stat-label">In R2</span>
          </button>
          <button
            className={`stat-card ${statusFilter === "not_in_r2" ? "active" : ""}`}
            onClick={() => setStatusFilter(statusFilter === "not_in_r2" ? "all" : "not_in_r2")}
          >
            <span className="stat-num" style={{ color: "var(--amber)" }}>
              {(inventory?.stats.localOnly ?? 0).toLocaleString()}
            </span>
            <span className="stat-label">Local Only</span>
          </button>
          <button
            className={`stat-card ${statusFilter === "missing" ? "active" : ""}`}
            onClick={() => setStatusFilter(statusFilter === "missing" ? "all" : "missing")}
          >
            <span className="stat-num" style={{ color: "var(--red)" }}>
              {(inventory?.stats.expectedMissingInR2 ?? 0).toLocaleString()}
            </span>
            <span className="stat-label">Missing in R2</span>
          </button>
          <button
            className={`stat-card ${statusFilter === "orphaned" ? "active" : ""}`}
            onClick={() => setStatusFilter(statusFilter === "orphaned" ? "all" : "orphaned")}
          >
            <span className="stat-num" style={{ color: "var(--purple)" }}>
              {(inventory?.stats.orphanedInR2 ?? 0).toLocaleString()}
            </span>
            <span className="stat-label">Orphaned R2</span>
          </button>
        </div>

        {/* Search & Kind Filter */}
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <input
            className="input"
            placeholder="Filter by filename, post slug, or R2 key…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className="input"
            style={{ width: 115, flexShrink: 0 }}
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as "all" | MediaKind)}
          >
            <option value="all">All types</option>
            <option value="image">Images</option>
            <option value="audio">Audio</option>
            <option value="video">Video</option>
            <option value="code">Code</option>
            <option value="data">Data</option>
          </select>
        </div>

        {playingUrl && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "6px 10px",
              borderRadius: 8,
              background: "var(--bg-2)",
              border: "1px solid var(--border-strong)",
            }}
          >
            <audio src={playingUrl} controls autoPlay style={{ height: 30, flex: 1 }} />
            <button className="btn btn-sm btn-ghost" onClick={() => setPlayingUrl(null)}>
              <Square size={12} />
            </button>
          </div>
        )}

        {/* Grouped Media List */}
        {grouped.length === 0 && !loading && (
          <div className="callout">No media items match the current filters.</div>
        )}

        {grouped.map(([groupKey, items]) => {
          const isOpen = expandedGroups[groupKey] ?? items.length <= 25;
          const limit = groupLimits[groupKey] ?? 40;
          const visibleSlice = items.slice(0, limit);
          const groupInR2 = items.filter(
            (i) => i.status === "in_r2_and_local" || i.status === "in_r2_only"
          ).length;
          const groupLocalOnly = items.filter((i) => i.status === "local_only").length;
          const groupMissing = items.filter((i) => i.status === "expected_missing_in_r2").length;
          const groupOrphaned = items.filter((i) => i.status === "orphaned_in_r2").length;
          const groupBytes = items.reduce((sum, i) => sum + (i.r2Size ?? i.localSize ?? 0), 0);
          const hasUnverifiedR2 = items.some((i) => i.r2Key && i.verifiedVia === "unverified");

          return (
            <div key={groupKey} className="media-group">
              <div className="media-group-head" onClick={() => toggleGroup(groupKey)} role="button">
                <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <strong style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis" }}>
                    {groupKey}
                  </strong>
                  <span style={{ fontSize: 11, color: "var(--muted)" }}>
                    ({items.length.toLocaleString()} · {formatBytes(groupBytes)})
                  </span>
                </div>

                <div
                  style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  {groupInR2 > 0 && (
                    <span className="status-pill ok">{groupInR2.toLocaleString()} R2</span>
                  )}
                  {groupLocalOnly > 0 && (
                    <span className="status-pill warn">{groupLocalOnly} local</span>
                  )}
                  {groupMissing > 0 && <span className="status-pill err">{groupMissing} missing</span>}
                  {groupOrphaned > 0 && (
                    <span className="status-pill purple">{groupOrphaned} orphan</span>
                  )}
                  {hasUnverifiedR2 && inventory?.r2Mode === "head_fallback" && (
                    <button
                      className="btn btn-sm"
                      disabled={verifyingGroup === groupKey}
                      onClick={() => handleVerifyGroup(groupKey, items)}
                      title="Verify R2 objects via HEAD requests to blog.lwarfield.dev/media/..."
                    >
                      {verifyingGroup === groupKey ? "Checking…" : "Verify HEAD"}
                    </button>
                  )}
                </div>
              </div>

              {isOpen && (
                <div className="media-group-items">
                  {visibleSlice.map((item) => {
                    const st = statusMeta(item.status);
                    const canDeleteFromR2 =
                      Boolean(item.r2Key) &&
                      (item.status === "in_r2_and_local" ||
                        item.status === "in_r2_only" ||
                        item.status === "orphaned_in_r2");
                    const canUploadToR2 =
                      Boolean(item.localPath) &&
                      (item.status === "local_only" || item.status === "expected_missing_in_r2");
                    const imgSrc =
                      item.mediaKind === "image"
                        ? item.localPath
                          ? `/local-asset/${item.localPath}`
                          : item.r2Url
                        : null;
                    const audioSrc =
                      item.mediaKind === "audio"
                        ? item.r2Url ?? (item.localPath ? `/local-asset/${item.localPath}` : null)
                        : null;

                    return (
                      <div key={item.id} className="media-row">
                        {canDeleteFromR2 && item.r2Key ? (
                          <input
                            type="checkbox"
                            checked={selectedR2Keys.has(item.r2Key)}
                            onChange={() => toggleSelectKey(item.r2Key!)}
                            title="Select for batch R2 removal"
                          />
                        ) : (
                          <span style={{ width: 13, flexShrink: 0 }} />
                        )}

                        <div className="media-thumb">
                          {imgSrc ? (
                            <img src={imgSrc} alt={item.name} loading="lazy" />
                          ) : item.mediaKind === "audio" ? (
                            <FileAudio size={18} />
                          ) : item.mediaKind === "video" ? (
                            <Film size={18} />
                          ) : item.mediaKind === "code" ? (
                            <FileCode2 size={18} />
                          ) : (
                            <ImageIcon size={18} />
                          )}
                        </div>

                        <div className="media-meta">
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <span className="media-name" title={item.r2Key ?? item.localPath ?? item.name}>
                              {item.name}
                            </span>
                            <span className={`status-pill ${st.cls}`} style={{ fontSize: 10.5, padding: "1px 6px" }}>
                              {st.label}
                              {item.verifiedVia === "head" ? " ✓" : ""}
                              {item.verifiedVia === "unverified" && item.r2Key ? " (unverified)" : ""}
                            </span>
                            {item.gitignored && (
                              <span style={{ fontSize: 10, color: "var(--muted)" }}>gitignored</span>
                            )}
                          </div>
                          <div className="media-sub" title={item.r2Key ?? item.localPath ?? ""}>
                            {item.r2Key ? `r2://${item.r2Key}` : item.localPath}
                          </div>
                          <div style={{ fontSize: 11, color: "var(--muted)", display: "flex", gap: 8 }}>
                            {item.localSize !== null && (
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                                <HardDrive size={10} /> {formatBytes(item.localSize)}
                              </span>
                            )}
                            {item.r2Size !== null && (
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                                <Cloud size={10} /> {formatBytes(item.r2Size)}
                              </span>
                            )}
                            <span>
                              {item.referencedBy.length > 0
                                ? `Used in ${item.referencedBy.map((p) => p.replace("content/", "")).join(", ")}`
                                : "Unreferenced"}
                            </span>
                          </div>
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                          {audioSrc && (
                            <button
                              className="btn btn-sm btn-icon btn-ghost"
                              title="Preview audio clip"
                              onClick={() => setPlayingUrl(audioSrc)}
                            >
                              <Play size={13} />
                            </button>
                          )}

                          {item.r2Url && (
                            <button
                              className="btn btn-sm btn-icon btn-ghost"
                              title="Copy public R2 URL"
                              onClick={() => copyText(item.r2Url!, "R2 URL")}
                            >
                              <Copy size={13} />
                            </button>
                          )}

                          {canUploadToR2 && (
                            <button
                              className="btn btn-sm"
                              title="Upload this local file to Cloudflare R2 (immutable)"
                              onClick={() => openUploadModal(item)}
                            >
                              <Upload size={12} />
                              To R2
                            </button>
                          )}

                          {item.mediaKind === "image" && item.localPath && (
                            <button
                              className="btn btn-sm btn-ghost"
                              title="Insert #image(...) at editor cursor"
                              onClick={() =>
                                onInsertSnippet(`#image("/${item.localPath}", alt: "")`)
                              }
                            >
                              Insert
                            </button>
                          )}

                          {canDeleteFromR2 && item.r2Key && (
                            <button
                              className="btn btn-sm btn-icon btn-danger"
                              title={`Remove ${item.r2Key} from Cloudflare R2`}
                              onClick={() => {
                                setDeleteErr(null);
                                setDeleteKeys([item.r2Key!]);
                              }}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {items.length > limit && (
                    <div style={{ padding: 8, textAlign: "center" }}>
                      <button
                        className="btn btn-sm"
                        onClick={() =>
                          setGroupLimits((prev) => ({ ...prev, [groupKey]: limit + 100 }))
                        }
                      >
                        Show 100 more ({items.length - limit} remaining)
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Upload to R2 Modal */}
      {uploadTarget && (
        <div className="modal-backdrop" onClick={() => setUploadTarget(null)}>
          <form
            className="modal"
            style={{ width: 520 }}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleUploadConfirm}
          >
            <div className="modal-header">
              <h3>Upload Media to Cloudflare R2</h3>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                onClick={() => setUploadTarget(null)}
              >
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              {uploadErr && <div className="callout err">{uploadErr}</div>}
              <div className="callout warn" style={{ display: "flex", gap: 8 }}>
                <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  Uploaded objects get{" "}
                  <code>Cache-Control: public, max-age=31536000, immutable</code>. Never overwrite an
                  existing key with different content — use a new version prefix instead.
                </span>
              </div>
              <div className="field">
                <label>Local File</label>
                <input className="input" readOnly value={uploadTarget.localPath ?? ""} />
              </div>
              <div className="field">
                <label>R2 Object Key (bucket: {inventory?.bucket})</label>
                <input
                  className="input"
                  required
                  value={uploadKey}
                  onChange={(e) => setUploadKey(e.target.value)}
                  style={{ fontFamily: "var(--font-mono)" }}
                />
                <span className="field-hint">
                  Public URL: {inventory?.publicBaseUrl}
                  {uploadKey.replace(/^\/+/, "")}
                </span>
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={recordManifest}
                  onChange={(e) => setRecordManifest(e.target.checked)}
                />
                <span>Record mapping in repo `media-manifest.json`</span>
              </label>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setUploadTarget(null)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={uploading}>
                <Upload size={13} />
                {uploading ? "Uploading…" : "Upload to R2"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Delete from R2 Confirmation Modal */}
      {deleteKeys && (
        <div className="modal-backdrop" onClick={() => setDeleteKeys(null)}>
          <div className="modal" style={{ width: 540 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Remove {deleteKeys.length} Object(s) from R2?</h3>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                onClick={() => setDeleteKeys(null)}
              >
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              {deleteErr && <div className="callout err">{deleteErr}</div>}
              <div className="callout warn" style={{ display: "flex", gap: 8 }}>
                <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  This permanently deletes the object(s) from bucket{" "}
                  <strong>{inventory?.bucket}</strong>. The blog Worker will return 404 immediately,
                  but browsers that already cached the immutable URL may keep their cached copy for
                  up to a year. Local files on disk are not deleted.
                </span>
              </div>
              <pre className="code-block">
                {deleteKeys.slice(0, 40).join("\n")}
                {deleteKeys.length > 40 ? `\n… and ${deleteKeys.length - 40} more` : ""}
              </pre>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setDeleteKeys(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={deleting}
                onClick={handleDeleteConfirm}
              >
                <Trash2 size={13} />
                {deleting ? "Deleting…" : `Delete ${deleteKeys.length} from R2`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
