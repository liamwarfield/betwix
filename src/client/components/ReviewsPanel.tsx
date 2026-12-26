import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  FileText,
  GitPullRequestDraft,
  MessageSquare,
  MessageSquarePlus,
  RefreshCw,
  Reply,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { CreateReviewItemInput, ResolvedReviewItem, ReviewAnchor } from "../../shared/types";
import { computeInlineDiff } from "../../shared/reviewAnchor";

interface ReviewsPanelProps {
  docPath: string | null;
  items: ResolvedReviewItem[];
  parseError?: string;
  mergeActive?: boolean;
  loading: boolean;
  selectedId: string | null;
  selectionNonce?: number;
  showOverlays: boolean;
  onToggleOverlays: () => void;
  onRefresh: () => void;
  onSelect: (item: ResolvedReviewItem, opts?: { focusEditor?: boolean }) => void;
  onAcceptSuggestion: (item: ResolvedReviewItem, replacementText: string) => Promise<void>;
  onRejectSuggestion: (item: ResolvedReviewItem) => Promise<void>;
  onResolveComment: (item: ResolvedReviewItem) => Promise<void>;
  onReopenItem: (item: ResolvedReviewItem) => Promise<void>;
  onDeleteItem: (item: ResolvedReviewItem) => Promise<void>;
  onReply: (item: ResolvedReviewItem, text: string) => Promise<boolean>;
  onCreateComment: (input: CreateReviewItemInput) => Promise<boolean>;
  onClearResolved: () => Promise<void>;
  getEditorSelectionAnchor: () => ReviewAnchor | null;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 14) return `${Math.round(s / 86400)}d ago`;
  return new Date(ts).toLocaleDateString();
}

function renderInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of text.matchAll(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*)/g)) {
    const idx = m.index ?? 0;
    if (idx > last) nodes.push(text.slice(last, idx));
    const tok = m[0];
    if (tok.startsWith("`")) nodes.push(<code key={k++} className="review-inline-code">{tok.slice(1, -1)}</code>);
    else if (tok.startsWith("**")) nodes.push(<strong key={k++}>{tok.slice(2, -2)}</strong>);
    else nodes.push(<em key={k++}>{tok.slice(1, -1)}</em>);
    last = idx + tok.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

const RichReviewText: React.FC<{ text: string }> = ({ text }) => (
  <div className="review-rich-text">
    {text.trim().split(/\n{2,}/).map((block, idx) => {
      const lines = block.split("\n");
      if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
        return (
          <ul key={idx} className="review-rich-list">
            {lines.map((l, i) => <li key={i}>{renderInline(l.replace(/^\s*[-*]\s+/, ""))}</li>)}
          </ul>
        );
      }
      return (
        <p key={idx} className="review-rich-p">
          {lines.map((line, i) => (
            <React.Fragment key={i}>{i > 0 && <br />}{renderInline(line)}</React.Fragment>
          ))}
        </p>
      );
    })}
  </div>
);

const truncateQuote = (q: string, max = 160) => {
  const c = q.replace(/\s*\n\s*/g, " ↵ ");
  return c.length <= max ? c : `${c.slice(0, max - 1)}…`;
};

function acceptBlockReason(item: ResolvedReviewItem, mergeActive: boolean): string | null {
  if (mergeActive) return "Resolve inline merge conflicts before accepting suggestions";
  if (item.outdated || !item.resolvedAnchor) return "Cannot auto-apply: quoted text changed in document";
  if (item.resolvedAnchor.ambiguous) return "Cannot auto-apply: quote matches multiple passages without context hints";
  return null;
}

export const ReviewsPanel: React.FC<ReviewsPanelProps> = ({
  docPath,
  items,
  parseError,
  mergeActive = false,
  loading,
  selectedId,
  selectionNonce = 0,
  showOverlays,
  onToggleOverlays,
  onRefresh,
  onSelect,
  onAcceptSuggestion,
  onRejectSuggestion,
  onResolveComment,
  onReopenItem,
  onDeleteItem,
  onReply,
  onCreateComment,
  onClearResolved,
  getEditorSelectionAnchor,
}) => {
  const [statusFilter, setStatusFilter] = useState<"open" | "resolved" | "all">("open");
  const [kindFilter, setKindFilter] = useState<"all" | "suggestion" | "comment" | "high">("all");
  const [showComposer, setShowComposer] = useState(false);
  const [composerAnchor, setComposerAnchor] = useState<ReviewAnchor | null>(null);
  const [composerTitle, setComposerTitle] = useState("");
  const [composerBody, setComposerBody] = useState("");
  const [composerSubmitting, setComposerSubmitting] = useState(false);
  const [replyOpenId, setReplyOpenId] = useState<string | null>(null);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    setShowComposer(false);
    setComposerAnchor(null);
    setComposerTitle("");
    setComposerBody("");
    setReplyOpenId(null);
    setReplyDrafts({});
  }, [docPath]);

  useEffect(() => {
    if (!selectedId || selectionNonce === 0) return;
    const target = items.find((i) => i.id === selectedId);
    if (!target) return;
    if (statusFilter === "open" && target.status !== "open") setStatusFilter("all");
    else if (statusFilter === "resolved" && target.status === "open") setStatusFilter("open");
    if (
      (kindFilter === "suggestion" && target.kind !== "suggestion") ||
      (kindFilter === "comment" && target.kind !== "comment") ||
      (kindFilter === "high" && target.severity !== "high")
    ) {
      setKindFilter("all");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionNonce]);

  useEffect(() => {
    if (!selectedId) return;
    const raf = requestAnimationFrame(() => {
      cardRefs.current.get(selectedId)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
    return () => cancelAnimationFrame(raf);
  }, [selectedId, selectionNonce, statusFilter, kindFilter]);

  const openCount = useMemo(() => items.filter((i) => i.status === "open").length, [items]);
  const resolvedCount = items.length - openCount;

  const statusScoped = useMemo(
    () => (statusFilter === "all" ? items : items.filter((i) => (statusFilter === "open" ? i.status === "open" : i.status !== "open"))),
    [items, statusFilter]
  );

  const filtered = useMemo(
    () =>
      statusScoped.filter((i) =>
        kindFilter === "all" ? true : kindFilter === "high" ? i.severity === "high" : i.kind === kindFilter
      ),
    [statusScoped, kindFilter]
  );

  const { docLevelItems, anchoredItems } = useMemo(() => {
    const docLevel: ResolvedReviewItem[] = [];
    const anchored: ResolvedReviewItem[] = [];
    for (const it of filtered) (it.anchor?.quote ? anchored : docLevel).push(it);
    anchored.sort((a, b) => {
      if (a.outdated !== b.outdated) return a.outdated ? 1 : -1;
      const df = (a.resolvedAnchor?.from ?? Infinity) - (b.resolvedAnchor?.from ?? Infinity);
      return df !== 0 ? df : (a.anchor?.lineHint ?? Infinity) - (b.anchor?.lineHint ?? Infinity);
    });
    return { docLevelItems: docLevel, anchoredItems: anchored };
  }, [filtered]);

  const navigable = useMemo(() => anchoredItems.filter((i) => i.resolvedAnchor), [anchoredItems]);

  const stepAnchored = (dir: -1 | 1) => {
    if (navigable.length === 0) return;
    const idx = navigable.findIndex((i) => i.id === selectedId);
    const next = idx === -1 ? (dir === 1 ? 0 : navigable.length - 1) : (idx + dir + navigable.length) % navigable.length;
    onSelect(navigable[next], { focusEditor: false });
  };

  const runAction = async (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id);
    try {
      await fn();
    } finally {
      setBusyId(null);
    }
  };

  const handleSubmitComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!composerBody.trim()) return;
    setComposerSubmitting(true);
    try {
      const ok = await onCreateComment({
        kind: "comment",
        author: "Liam",
        title: composerTitle.trim() || undefined,
        comment: composerBody.trim(),
        category: composerAnchor ? "general" : "overall",
        severity: "normal",
        anchor: composerAnchor,
      });
      if (ok) {
        setShowComposer(false);
        setComposerAnchor(null);
        setComposerTitle("");
        setComposerBody("");
        setStatusFilter("open");
      }
    } finally {
      setComposerSubmitting(false);
    }
  };

  const renderCard = (item: ResolvedReviewItem) => {
    const isBusy = busyId === item.id;
    const isOpen = item.status === "open";
    const isSug = item.kind === "suggestion";
    const hasRep = isSug && typeof item.replacement === "string";
    const isDocLevel = !item.anchor?.quote;
    const blockReason = acceptBlockReason(item, mergeActive);
    const lineLabel = item.resolvedAnchor
      ? item.resolvedAnchor.line === item.resolvedAnchor.endLine
        ? `L${item.resolvedAnchor.line}`
        : `L${item.resolvedAnchor.line}–${item.resolvedAnchor.endLine}`
      : item.anchor?.lineHint
        ? `~L${item.anchor.lineHint}`
        : null;
    const statusCls = item.status === "accepted" ? "ok" : item.status === "rejected" ? "err" : "info";

    return (
      <div
        key={item.id}
        ref={(el) => {
          if (el) cardRefs.current.set(item.id, el);
          else cardRefs.current.delete(item.id);
        }}
        className={`review-card ${isSug ? "is-suggestion" : "is-comment"}${isDocLevel ? " is-doc-level" : ""}${
          item.id === selectedId ? " is-selected" : ""
        }${!isOpen ? " is-closed" : ""}`}
        tabIndex={0}
        onClick={() => onSelect(item)}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            onSelect(item);
          }
        }}
      >
        <div className="review-card-header">
          <div className="review-badges">
            <span className={`review-kind-pill ${item.kind}`}>
              {isSug ? <GitPullRequestDraft size={11} /> : isDocLevel ? <FileText size={11} /> : <MessageSquare size={11} />}
              {isSug ? "Suggestion" : isDocLevel ? "Overall" : "Comment"}
            </span>
            {item.severity === "high" && isOpen && <span className="status-pill err review-mini-pill">High</span>}
            {item.category && item.category !== "overall" && <span className="review-cat-pill">{item.category}</span>}
            {!isOpen && <span className={`status-pill ${statusCls} review-mini-pill`}>{item.status}</span>}
            {lineLabel && <span className="review-line-tag">{lineLabel}</span>}
          </div>
          <div className="review-meta-right">
            <span className="review-author">{item.author}</span>
            {item.createdAt && <span title={item.createdAt}>· {formatRelativeTime(item.createdAt)}</span>}
          </div>
        </div>

        {item.title && <div className="review-card-title">{item.title}</div>}

        {isOpen && item.outdated && (
          <div className="review-outdated-note"><AlertCircle size={12} /><span>Outdated — quoted text no longer matches document</span></div>
        )}
        {isOpen && item.resolvedAnchor?.ambiguous && (
          <div className="review-outdated-note"><AlertCircle size={12} /><span>Ambiguous anchor — quote appears multiple times without context</span></div>
        )}
        {isOpen && isSug && !hasRep && (
          <div className="review-outdated-note"><AlertCircle size={12} /><span>Missing replacement text in review JSON — cannot auto-apply</span></div>
        )}

        {hasRep && item.anchor?.quote && (
          <div className="review-diff-box">
            {item.resolvedAnchor?.contextBefore && <span className="review-diff-ctx">…{item.resolvedAnchor.contextBefore}</span>}
            {computeInlineDiff(item.resolvedAnchor?.matchedText ?? item.anchor.quote, item.replacement!).map((seg, i) => (
              <span key={i} className={`review-diff-${seg.type === "equal" ? "eq" : seg.type}`}>{seg.text}</span>
            ))}
            {item.resolvedAnchor?.contextAfter && <span className="review-diff-ctx">{item.resolvedAnchor.contextAfter}…</span>}
            {item.replacement === "" && <span className="review-del-chip">delete</span>}
          </div>
        )}

        {(!isSug || !hasRep) && item.anchor?.quote && (
          <div className="review-quote-box">“{truncateQuote(item.anchor.quote)}”</div>
        )}

        {item.comment && <RichReviewText text={item.comment} />}

        {item.replies.length > 0 && (
          <div className="review-replies" onClick={(e) => e.stopPropagation()}>
            {item.replies.map((r) => (
              <div key={r.id} className="review-reply-row">
                <div className="review-reply-head"><strong>{r.author}</strong><span>{formatRelativeTime(r.createdAt)}</span></div>
                <div className="review-reply-text">{r.text}</div>
              </div>
            ))}
          </div>
        )}

        <div className="review-actions" onClick={(e) => e.stopPropagation()}>
          {isOpen && isSug && (
            <>
              {hasRep && (
                <>
                  <button
                    className="btn btn-sm btn-review-accept"
                    disabled={isBusy || Boolean(blockReason)}
                    title={blockReason ?? "Apply this suggested edit (Ctrl+Z to undo & reopen)"}
                    onClick={() => void runAction(item.id, () => onAcceptSuggestion(item, item.replacement!))}
                  >
                    <Check size={12} />
                    {item.replacement === "" ? "Accept Deletion" : "Accept"}
                  </button>
                  {item.alternatives?.map((alt, idx) => (
                    <button
                      key={idx}
                      className="btn btn-sm"
                      disabled={isBusy || Boolean(blockReason)}
                      title={blockReason ?? `Apply alternative: "${alt}"`}
                      onClick={() => void runAction(item.id, () => onAcceptSuggestion(item, alt))}
                    >
                      <Check size={11} />
                      {alt.length > 26 ? `“${alt.slice(0, 23)}…”` : `“${alt}”`}
                    </button>
                  ))}
                </>
              )}
              <button className="btn btn-sm btn-ghost" disabled={isBusy} onClick={() => void runAction(item.id, () => onRejectSuggestion(item))}>
                <X size={12} />Reject
              </button>
            </>
          )}

          {isOpen && !isSug && (
            <button className="btn btn-sm btn-review-accept" disabled={isBusy} onClick={() => void runAction(item.id, () => onResolveComment(item))}>
              <CheckCheck size={12} />Resolve
            </button>
          )}

          {!isOpen && (
            <button className="btn btn-sm" disabled={isBusy} onClick={() => void runAction(item.id, () => onReopenItem(item))}>
              <RotateCcw size={11} />Reopen
            </button>
          )}

          <button
            className="btn btn-sm btn-ghost"
            disabled={isBusy}
            onClick={() => setReplyOpenId(replyOpenId === item.id ? null : item.id)}
          >
            <Reply size={12} />Reply
          </button>

          <button
            className="btn btn-sm btn-ghost btn-icon"
            style={{ marginLeft: "auto", color: "var(--muted)" }}
            disabled={isBusy}
            onClick={() => void runAction(item.id, () => onDeleteItem(item))}
            title="Delete this review item"
          >
            <Trash2 size={12} />
          </button>
        </div>

        {replyOpenId === item.id && (
          <form
            className="review-reply-form"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              const draft = (replyDrafts[item.id] ?? "").trim();
              if (!draft) return;
              void runAction(item.id, async () => {
                if (await onReply(item, draft)) setReplyDrafts((p) => ({ ...p, [item.id]: "" }));
              });
            }}
          >
            <input
              className="input"
              autoFocus
              placeholder="Add a reply (visible to agents on next pass)…"
              value={replyDrafts[item.id] ?? ""}
              onChange={(e) => setReplyDrafts((p) => ({ ...p, [item.id]: e.target.value }))}
            />
            <button type="submit" className="btn btn-sm btn-primary" disabled={isBusy || !(replyDrafts[item.id] ?? "").trim()}>
              <Send size={11} />Send
            </button>
          </form>
        )}
      </div>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div className="pane-toolbar">
        <div className="review-badges">
          {(["open", "resolved", "all"] as const).map((k) => (
            <button key={k} className={`btn btn-sm ${statusFilter === k ? "btn-primary" : "btn-ghost"}`} onClick={() => setStatusFilter(k)}>
              {k[0].toUpperCase() + k.slice(1)} ({k === "open" ? openCount : k === "resolved" ? resolvedCount : items.length})
            </button>
          ))}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
          {navigable.length > 0 && (
            <>
              <button className="btn btn-sm btn-icon btn-ghost" onClick={() => stepAnchored(-1)} title="Previous anchored item"><ChevronUp size={13} /></button>
              <button className="btn btn-sm btn-icon btn-ghost" onClick={() => stepAnchored(1)} title="Next anchored item"><ChevronDown size={13} /></button>
            </>
          )}
          <button className={`btn btn-sm ${showOverlays ? "" : "btn-ghost"}`} onClick={onToggleOverlays} title="Toggle inline highlights & suggestion previews">
            {showOverlays ? <Eye size={12} /> : <EyeOff size={12} />}Inline
          </button>
          <button
            className="btn btn-sm btn-primary"
            disabled={!docPath}
            onClick={() => {
              setComposerAnchor(getEditorSelectionAnchor());
              setComposerTitle("");
              setComposerBody("");
              setShowComposer(true);
            }}
            title="Add a comment (anchors to current selection if any)"
          >
            <MessageSquarePlus size={12} />Comment
          </button>
          <button className="btn btn-sm btn-icon btn-ghost" onClick={onRefresh} disabled={loading} title="Reload reviews">
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {statusScoped.length > 0 && (
        <div className="review-filter-bar">
          <div className="review-badges">
            {(
              [
                ["all", "All"],
                ["suggestion", `Suggestions (${statusScoped.filter((i) => i.kind === "suggestion").length})`],
                ["comment", `Comments (${statusScoped.filter((i) => i.kind === "comment").length})`],
                ...(statusScoped.some((i) => i.severity === "high")
                  ? [["high", `High (${statusScoped.filter((i) => i.severity === "high").length})`]]
                  : []),
              ] as Array<["all" | "suggestion" | "comment" | "high", string]>
            ).map(([k, lbl]) => (
              <button key={k} className={`review-chip ${k === "high" ? "high " : ""}${kindFilter === k ? "active" : ""}`} onClick={() => setKindFilter(k)}>
                {lbl}
              </button>
            ))}
          </div>
          {resolvedCount > 0 && (
            <button className="btn btn-sm btn-ghost" style={{ fontSize: 11, color: "var(--muted)" }} onClick={() => void onClearResolved()}>
              Clear Resolved ({resolvedCount})
            </button>
          )}
        </div>
      )}

      <div className="panel-scroll">
        <div style={{ fontSize: 11, color: "var(--muted)" }}>
          {docPath ? `.betwix/reviews/${docPath}.json` : "No document selected"} · Individual approval per suggestion
        </div>

        {parseError && (
          <div className="callout err">
            <strong>Could not parse review file</strong>
            <div style={{ marginTop: 3, fontSize: 11.5 }}>{parseError}</div>
            <div style={{ marginTop: 3, fontSize: 11, opacity: 0.85 }}>Mutations are paused until the JSON syntax is fixed.</div>
          </div>
        )}

        {mergeActive && (
          <div className="callout warn" style={{ fontSize: 11.5 }}>
            Inline merge is active — review overlays and Accept buttons are paused until merge conflicts are resolved.
          </div>
        )}

        {showComposer && (
          <form className="review-composer" onSubmit={handleSubmitComment}>
            <div className="review-card-header">
              <strong style={{ fontSize: 12 }}>{composerAnchor ? "New Anchored Comment" : "New Document Comment"}</strong>
              <button type="button" className="btn btn-sm btn-ghost btn-icon" onClick={() => setShowComposer(false)}><X size={13} /></button>
            </div>
            {composerAnchor ? (
              <div className="review-quote-box" style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <span>“{truncateQuote(composerAnchor.quote, 120)}”</span>
                <button type="button" className="btn btn-sm btn-ghost" style={{ padding: "0 5px", fontSize: 10.5 }} onClick={() => setComposerAnchor(null)}>Unanchor</button>
              </div>
            ) : (
              <span style={{ fontSize: 11, color: "var(--muted)" }}>Tip: select text in the editor before clicking Comment to anchor it.</span>
            )}
            <input className="input" placeholder="Title (optional)" value={composerTitle} onChange={(e) => setComposerTitle(e.target.value)} />
            <textarea className="input" rows={3} autoFocus required placeholder="Write a note for yourself or an agent…" value={composerBody} onChange={(e) => setComposerBody(e.target.value)} />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
              <button type="button" className="btn btn-sm" onClick={() => setShowComposer(false)}>Cancel</button>
              <button type="submit" className="btn btn-sm btn-primary" disabled={composerSubmitting || !composerBody.trim()}>
                {composerSubmitting ? "Saving…" : "Add Comment"}
              </button>
            </div>
          </form>
        )}

        {!parseError && filtered.length === 0 && !loading && !showComposer && (
          <div className="callout ok" style={{ display: "flex", alignItems: "flex-start", gap: 9 }}>
            <Sparkles size={15} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              {items.length === 0 ? (
                <><strong>No agent reviews or comments yet.</strong><div style={{ marginTop: 4, fontSize: 11.5, opacity: 0.9 }}>Agent comments and individual suggested edits will appear here and inline automatically.</div></>
              ) : statusFilter === "open" && openCount === 0 ? (
                <><strong>All review items resolved!</strong> Switch to Resolved ({resolvedCount}) to view history or reopen.</>
              ) : (
                <span>No review items match the current filter.</span>
              )}
            </div>
          </div>
        )}

        {docLevelItems.length > 0 && (
          <div className="review-section">
            <div className="review-section-label">Document Feedback ({docLevelItems.length})</div>
            {docLevelItems.map(renderCard)}
          </div>
        )}

        {anchoredItems.length > 0 && (
          <div className="review-section">
            {docLevelItems.length > 0 && <div className="review-section-label">Inline Comments &amp; Suggestions ({anchoredItems.length})</div>}
            {anchoredItems.map(renderCard)}
          </div>
        )}
      </div>
    </div>
  );
};
