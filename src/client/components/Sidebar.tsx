import React, { useState } from "react";
import {
  FileCode2,
  FileText,
  Home,
  LayoutTemplate,
  MessageSquareText,
  Palette,
  Plus,
  RefreshCw,
  X,
} from "lucide-react";
import type { BlogFileSummary, DocumentReviewsSummary, FileCategory } from "../../shared/types";

interface SidebarProps {
  files: BlogFileSummary[];
  activePath: string | null;
  dirtyPath: string | null;
  reviewSummaries: Record<string, DocumentReviewsSummary>;
  onSelect: (path: string) => void;
  onRefresh: () => void;
  onCreatePage: (payload: {
    slug: string;
    title: string;
    kind: "post" | "section";
    description?: string;
    draft?: boolean;
    createAssetDir?: boolean;
  }) => Promise<void>;
}

const GROUPS: Array<{ key: FileCategory; label: string }> = [
  { key: "home", label: "Home" },
  { key: "post", label: "Posts" },
  { key: "section", label: "Sections" },
  { key: "template", label: "Templates" },
  { key: "style", label: "Styles" },
  { key: "script", label: "Scripts" },
];

function categoryIcon(cat: FileCategory) {
  switch (cat) {
    case "home":
      return <Home size={13} />;
    case "post":
    case "section":
      return <FileText size={13} />;
    case "template":
      return <LayoutTemplate size={13} />;
    case "style":
      return <Palette size={13} />;
    case "script":
      return <FileCode2 size={13} />;
  }
}

export const Sidebar: React.FC<SidebarProps> = ({
  files,
  activePath,
  dirtyPath,
  reviewSummaries,
  onSelect,
  onRefresh,
  onCreatePage,
}) => {
  const [filter, setFilter] = useState("");
  const [showNew, setShowNew] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newSlug, setNewSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [newKind, setNewKind] = useState<"post" | "section">("post");
  const [newDesc, setNewDesc] = useState("");
  const [newDraft, setNewDraft] = useState(true);
  const [createAssetDir, setCreateAssetDir] = useState(true);
  const [creating, setCreating] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);

  const q = filter.trim().toLowerCase();
  const filtered = q
    ? files.filter(
        (f) =>
          f.path.toLowerCase().includes(q) ||
          (f.meta.title ?? "").toLowerCase().includes(q) ||
          f.slug.toLowerCase().includes(q)
      )
    : files;

  const autoSlug = (title: string) =>
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");

  const handleTitleChange = (val: string) => {
    setNewTitle(val);
    if (!slugTouched) setNewSlug(autoSlug(val));
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateErr(null);
    setCreating(true);
    try {
      await onCreatePage({
        slug: newSlug || autoSlug(newTitle),
        title: newTitle,
        kind: newKind,
        description: newDesc,
        draft: newDraft,
        createAssetDir,
      });
      setShowNew(false);
      setNewTitle("");
      setNewSlug("");
      setSlugTouched(false);
      setNewDesc("");
    } catch (err) {
      setCreateErr(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <input
          className="input"
          placeholder="Filter files…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <button
          className="btn btn-icon btn-sm"
          title="New Post or Section"
          onClick={() => setShowNew(true)}
        >
          <Plus size={14} />
        </button>
        <button
          className="btn btn-icon btn-sm btn-ghost"
          title="Refresh file list"
          onClick={onRefresh}
        >
          <RefreshCw size={13} />
        </button>
      </div>

      <div className="sidebar-list">
        {GROUPS.map((g) => {
          const groupFiles = filtered.filter((f) => f.category === g.key);
          if (groupFiles.length === 0) return null;
          return (
            <div key={g.key}>
              <div className="sidebar-group-label">{g.label}</div>
              {groupFiles.map((f) => {
                const isActive = f.path === activePath;
                const isDirty = f.path === dirtyPath;
                const displayTitle = f.meta.title || f.name;
                const reviewSum = reviewSummaries[f.path];
                const openReviews = reviewSum?.open ?? 0;
                return (
                  <button
                    key={f.path}
                    className={`file-row ${isActive ? "active" : ""}`}
                    onClick={() => onSelect(f.path)}
                    title={f.path}
                  >
                    <div className="file-row-top">
                      <span
                        className="file-title"
                        style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                      >
                        <span style={{ color: "var(--muted)", flexShrink: 0 }}>
                          {categoryIcon(f.category)}
                        </span>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                          {displayTitle}
                          {isDirty ? " •" : ""}
                        </span>
                      </span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                        {openReviews > 0 && (
                          <span
                            className={`review-sidebar-tag ${reviewSum.high > 0 ? "is-high" : ""}`}
                            title={`${reviewSum.suggestions} open suggestion(s), ${reviewSum.comments} open comment(s)`}
                          >
                            <MessageSquareText size={10} />
                            {openReviews}
                          </span>
                        )}
                        {f.meta.draft && <span className="draft-tag">DRAFT</span>}
                      </span>
                    </div>
                    <div className="file-sub">
                      <span>{f.meta.date ?? f.slug}</span>
                      {f.wordCount > 0 && <span>· {f.wordCount.toLocaleString()}w</span>}
                    </div>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>

      {showNew && (
        <div className="modal-backdrop" onClick={() => setShowNew(false)}>
          <form
            className="modal"
            style={{ width: 460 }}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreateSubmit}
          >
            <div className="modal-header">
              <h3>New Blog Page</h3>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                onClick={() => setShowNew(false)}
              >
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              {createErr && <div className="callout err">{createErr}</div>}
              <div className="field">
                <label>Kind</label>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className={`btn ${newKind === "post" ? "btn-primary" : ""}`}
                    onClick={() => setNewKind("post")}
                  >
                    Post (content/&lt;slug&gt;.typ)
                  </button>
                  <button
                    type="button"
                    className={`btn ${newKind === "section" ? "btn-primary" : ""}`}
                    onClick={() => setNewKind("section")}
                  >
                    Section (content/&lt;slug&gt;/main.typ)
                  </button>
                </div>
              </div>
              <div className="field">
                <label>Title</label>
                <input
                  className="input"
                  required
                  autoFocus
                  placeholder="e.g. How I built my custom blog editor"
                  value={newTitle}
                  onChange={(e) => handleTitleChange(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Slug</label>
                <input
                  className="input"
                  required
                  placeholder="my-post-slug"
                  value={newSlug}
                  onChange={(e) => {
                    setSlugTouched(true);
                    setNewSlug(e.target.value);
                  }}
                />
                <span className="field-hint">
                  File:{" "}
                  {newKind === "post"
                    ? `content/${newSlug || "<slug>"}.typ`
                    : `content/${newSlug || "<slug>"}/main.typ`}
                </span>
              </div>
              <div className="field">
                <label>Description (optional)</label>
                <input
                  className="input"
                  placeholder="Short blurb for home page & meta tags"
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                />
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={newDraft}
                  onChange={(e) => setNewDraft(e.target.checked)}
                />
                <span>Start as draft (`draft: true`)</span>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={createAssetDir}
                  onChange={(e) => setCreateAssetDir(e.target.checked)}
                />
                <span>Create `assets/{newSlug || "<slug>"}/` folder</span>
              </label>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowNew(false)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={creating}>
                {creating ? "Creating…" : "Create Page"}
              </button>
            </div>
          </form>
        </div>
      )}
    </aside>
  );
};
