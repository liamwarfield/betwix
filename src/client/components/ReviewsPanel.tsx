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
import type {
  CreateReviewItemInput,
  ResolvedReviewItem,
  ReviewAnchor,
} from "../../shared/types";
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
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 45) return "just now";
  if (diffSec < 3600) return `${Math.round(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.round(diffSec / 3600)}h ago`;
  if (diffSec < 86400 * 14) return `${Math.round(diffSec / 86400)}d ago`;
  return new Date(ts).toLocaleDateString();
}

function renderInlineFormatted(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) {
      nodes.push(text.slice(last, m.index));
    }
    const tok = m[0];
    if (tok.startsWith("`") && tok.endsWith("`")) {
      nodes.push(
        <code key={key++} className="review-inline-code">
          {tok.slice(1, -1)}
        </code>
      );
    } else if (tok.startsWith("**") && tok.endsWith("**")) {
      nodes.push(<strong key={key++}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      nodes.push(<em key={key++}>{tok.slice(1, -1)}</em>);
    } else {
      nodes.push(tok);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

const RichReviewText: React.FC<{ text: string }> = ({ text }) => {
  const blocks = text.trim().split(/\n{2,}/);
  return (
    <div className="review-rich-text">
      {blocks.map((block, idx) => {
        const lines = block.split("\n");
        const isBulletList = lines.every((l) => /^\s*[-*]\s+/.test(l));
        if (isBulletList) {
          return (
            <ul key={idx} className="review-rich-list">
              {lines.map((l, i) => (
                <li key={i}>{renderInlineFormatted(l.replace(/^\s*[-*]\s+/, ""))}</li>
              ))}
            </ul>
          );
        }
        return (
          <p key={idx} className="review-rich-p">
            {lines.map((line, i) => (
              <React.Fragment key={i}>
                {i > 0 && <br />}
                {renderInlineFormatted(line)}
              </React.Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
};

function truncateQuote(quote: string, maxLen = 170): string {
  const compact = quote.replace(/\s*\n\s*/g, " ↵ ");
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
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
  const [categoryFilter, setCategoryFilter] = useState<string>("all");

  // New comment composer
  const [showComposer, setShowComposer] = useState(false);
  const [composerAnchor, setComposerAnchor] = useState<ReviewAnchor | null>(null);
  const [composerTitle, setComposerTitle] = useState("");
  const [composerBody, setComposerBody] = useState("");
  const [composerSubmitting, setComposerSubmitting] = useState(false);

  // Per-card reply state
  const [replyOpenId, setReplyOpenId] = useState<string | null>(null);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  // Reset composer/reply drafts if docPath changes
  useEffect(() => {
    setShowComposer(false);
    setComposerAnchor(null);
    setComposerTitle("");
    setComposerBody("");
    setReplyOpenId(null);
    setReplyDrafts({});
  }, [docPath]);

  // Ensure a card opened explicitly from the editor isn't hidden by active filters
  useEffect(() => {
    if (!selectedId || selectionNonce === 0) return;
    const target = items.find((i) => i.id === selectedId);
    if (!target) return;
    if (statusFilter === "open" && target.status !== "open") {
      setStatusFilter("all");
    } else if (statusFilter === "resolved" && target.status === "open") {
      setStatusFilter("open");
    }
    if (
      (kindFilter === "suggestion" && target.kind !== "suggestion") ||
      (kindFilter === "comment" && target.kind !== "comment") ||
      (kindFilter === "high" && target.severity !== "high")
    ) {
      setKindFilter("all");
    }
    if (categoryFilter !== "all" && target.category !== categoryFilter) {
      setCategoryFilter("all");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionNonce]);

  // Scroll selected review card into view (runs on selectedId OR repeated Open in Reviews)
  useEffect(() => {
    if (!selectedId) return;
    const raf = requestAnimationFrame(() => {
      const el = cardRefs.current.get(selectedId);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [selectedId, selectionNonce, statusFilter, kindFilter, categoryFilter]);

  const counts = useMemo(() => {
    let open = 0;
    let resolved = 0;
    let openSuggestions = 0;
    let openComments = 0;
    let openHigh = 0;
    for (const it of items) {
      if (it.status === "open") {
        open++;
        if (it.kind === "suggestion") openSuggestions++;
        else openComments++;
        if (it.severity === "high") openHigh++;
      } else {
        resolved++;
      }
    }
    return { open, resolved, openSuggestions, openComments, openHigh };
  }, [items]);

  const statusScoped = useMemo(() => {
    if (statusFilter === "open") return items.filter((i) => i.status === "open");
    if (statusFilter === "resolved") return items.filter((i) => i.status !== "open");
    return items;
  }, [items, statusFilter]);

  const categories = useMemo(() => {
    const map = new Map<string, number>();
    for (const it of statusScoped) {
      if (it.category) {
        map.set(it.category, (map.get(it.category) ?? 0) + 1);
      }
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [statusScoped]);

  useEffect(() => {
    if (categoryFilter !== "all" && !categories.some(([c]) => c === categoryFilter)) {
      setCategoryFilter("all");
    }
  }, [categories, categoryFilter]);

  const filtered = useMemo(() => {
    return statusScoped.filter((it) => {
      if (kindFilter === "suggestion" && it.kind !== "suggestion") return false;
      if (kindFilter === "comment" && it.kind !== "comment") return false;
      if (kindFilter === "high" && it.severity !== "high") return false;
      if (categoryFilter !== "all" && it.category !== categoryFilter) return false;
      return true;
    });
  }, [statusScoped, kindFilter, categoryFilter]);

  // Split into document-level ("overall") comments and anchored items sorted in document order
  const { docLevelItems, anchoredItems } = useMemo(() => {
    const docLevel: ResolvedReviewItem[] = [];
    const anchored: ResolvedReviewItem[] = [];
    for (const it of filtered) {
      if (!it.anchor || !it.anchor.quote) {
        docLevel.push(it);
      } else {
        anchored.push(it);
      }
    }
    anchored.sort((a, b) => {
      // Outdated items go after live anchored items
      if (a.outdated !== b.outdated) return a.outdated ? 1 : -1;
      const aFrom = a.resolvedAnchor?.from ?? Number.MAX_SAFE_INTEGER;
      const bFrom = b.resolvedAnchor?.from ?? Number.MAX_SAFE_INTEGER;
      if (aFrom !== bFrom) return aFrom - bFrom;
      const aHint = a.anchor?.lineHint ?? Number.MAX_SAFE_INTEGER;
      const bHint = b.anchor?.lineHint ?? Number.MAX_SAFE_INTEGER;
      return aHint - bHint;
    });
    return { docLevelItems: docLevel, anchoredItems: anchored };
  }, [filtered]);

  const navigableItems = useMemo(
    () => anchoredItems.filter((i) => i.resolvedAnchor !== null),
    [anchoredItems]
  );

  const stepAnchored = (dir: "prev" | "next") => {
    if (navigableItems.length === 0) return;
    const curIdx = navigableItems.findIndex((i) => i.id === selectedId);
    let nextIdx: number;
    if (curIdx === -1) {
      nextIdx = dir === "next" ? 0 : navigableItems.length - 1;
    } else {
      nextIdx =
        dir === "next"
          ? (curIdx + 1) % navigableItems.length
          : (curIdx - 1 + navigableItems.length) % navigableItems.length;
    }
    onSelect(navigableItems[nextIdx], { focusEditor: false });
  };

  const openNewCommentComposer = () => {
    const sel = getEditorSelectionAnchor();
    setComposerAnchor(sel);
    setComposerTitle("");
    setComposerBody("");
    setShowComposer(true);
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

  const handleSendReply = async (item: ResolvedReviewItem) => {
    const draft = (replyDrafts[item.id] ?? "").trim();
    if (!draft) return;
    setBusyId(item.id);
    try {
      const ok = await onReply(item, draft);
      if (ok) {
        setReplyDrafts((prev) => ({ ...prev, [item.id]: "" }));
      }
    } finally {
      setBusyId(null);
    }
  };

  const runAction = async (itemId: string, fn: () => Promise<void>) => {
    setBusyId(itemId);
    try {
      await fn();
    } finally {
      setBusyId(null);
    }
  };

  const renderCard = (item: ResolvedReviewItem) => {
    const isSelected = item.id === selectedId;
    const isBusy = busyId === item.id;
    const isOpen = item.status === "open";
    const isSuggestion = item.kind === "suggestion";
    const hasValidReplacement = isSuggestion && typeof item.replacement === "string";
    const isDocLevel = !item.anchor || !item.anchor.quote;
    const replyOpen = replyOpenId === item.id;
    const lineLabel = item.resolvedAnchor
      ? item.resolvedAnchor.line === item.resolvedAnchor.endLine
        ? `L${item.resolvedAnchor.line}`
        : `L${item.resolvedAnchor.line}–${item.resolvedAnchor.endLine}`
      : item.anchor?.lineHint
        ? `~L${item.anchor.lineHint}`
        : null;

    const statusBadgeClass =
      item.status === "accepted"
        ? "ok"
        : item.status === "rejected"
          ? "err"
          : item.status === "resolved"
            ? "info"
            : "";

    return (
      <div
        key={item.id}
        ref={(el) => {
          if (el) cardRefs.current.set(item.id, el);
          else cardRefs.current.delete(item.id);
        }}
        className={`review-card ${isSuggestion ? "is-suggestion" : "is-comment"} ${
          isDocLevel ? "is-doc-level" : ""
        } ${isSelected ? "is-selected" : ""} ${!isOpen ? "is-closed" : ""}`}
        tabIndex={0}
        onClick={() => onSelect(item)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelect(item);
          }
        }}
      >
        <div className="review-card-header">
          <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap", minWidth: 0 }}>
            <span className={`review-kind-pill ${isSuggestion ? "suggestion" : "comment"}`}>
              {isSuggestion ? (
                <>
                  <GitPullRequestDraft size={11} />
                  Suggestion
                </>
              ) : isDocLevel ? (
                <>
                  <FileText size={11} />
                  Overall
                </>
              ) : (
                <>
                  <MessageSquare size={11} />
                  Comment
                </>
              )}
            </span>

            {item.severity === "high" && isOpen && (
              <span className="status-pill err" style={{ padding: "1px 6px", fontSize: 10.5 }}>
                High
              </span>
            )}

            {item.category && item.category !== "overall" && (
              <span className="review-cat-pill">{item.category}</span>
            )}

            {!isOpen && (
              <span
                className={`status-pill ${statusBadgeClass}`}
                style={{ padding: "1px 6px", fontSize: 10.5, textTransform: "capitalize" }}
              >
                {item.status}
              </span>
            )}

            {lineLabel && (
              <span className="review-line-tag" title="Line number in document">
                {lineLabel}
              </span>
            )}
          </div>

          <div className="review-meta-right">
            <span className="review-author">{item.author}</span>
            {item.createdAt && (
              <span className="review-time" title={item.createdAt}>
                · {formatRelativeTime(item.createdAt)}
              </span>
            )}
          </div>
        </div>

        {item.title && <div className="review-card-title">{item.title}</div>}

        {/* Outdated or malformed notice */}
        {item.outdated && isOpen && (
          <div className="review-outdated-note">
            <AlertCircle size={12} />
            <span>Outdated — quoted text no longer matches current document</span>
          </div>
        )}
        {isOpen && item.resolvedAnchor?.ambiguous && (
          <div className="review-outdated-note">
            <AlertCircle size={12} />
            <span>Ambiguous anchor — quote appears multiple times without context hints</span>
          </div>
        )}
        {isOpen && isSuggestion && !hasValidReplacement && (
          <div className="review-outdated-note">
            <AlertCircle size={12} />
            <span>Missing replacement text in review JSON — cannot auto-apply</span>
          </div>
        )}

        {/* Suggestion inline diff */}
        {hasValidReplacement && item.anchor?.quote && (
          <div className="review-diff-box">
            {item.resolvedAnchor?.contextBefore && (
              <span className="review-diff-ctx">…{item.resolvedAnchor.contextBefore}</span>
            )}
            {computeInlineDiff(
              item.resolvedAnchor?.matchedText ?? item.anchor.quote,
              item.replacement!
            ).map((seg, idx) => (
              <span
                key={idx}
                className={
                  seg.type === "del"
                    ? "review-diff-del"
                    : seg.type === "ins"
                      ? "review-diff-ins"
                      : "review-diff-eq"
                }
              >
                {seg.text}
              </span>
            ))}
            {item.resolvedAnchor?.contextAfter && (
              <span className="review-diff-ctx">{item.resolvedAnchor.contextAfter}…</span>
            )}
            {item.replacement === "" && (
              <span className="review-del-chip">delete</span>
            )}
          </div>
        )}

        {/* Alternative suggestions list */}
        {hasValidReplacement && item.alternatives && item.alternatives.length > 0 && isOpen && (
          <div className="review-alts-note">
            <span style={{ color: "var(--muted)", fontSize: 11 }}>Alternatives:</span>
            {item.alternatives.map((alt, i) => (
              <code key={i} className="review-inline-code">
                {alt || "(delete)"}
              </code>
            ))}
          </div>
        )}

        {/* Comment anchored quote (or malformed suggestion missing replacement) */}
        {(!isSuggestion || !hasValidReplacement) && item.anchor?.quote && (
          <div className="review-quote-box">“{truncateQuote(item.anchor.quote)}”</div>
        )}

        {/* Comment / explanation body */}
        {item.comment && <RichReviewText text={item.comment} />}

        {/* Replies thread */}
        {item.replies.length > 0 && (
          <div className="review-replies" onClick={(e) => e.stopPropagation()}>
            {item.replies.map((r) => (
              <div key={r.id} className="review-reply-row">
                <div className="review-reply-head">
                  <strong>{r.author}</strong>
                  <span>{formatRelativeTime(r.createdAt)}</span>
                </div>
                <div className="review-reply-text">{r.text}</div>
              </div>
            ))}
          </div>
        )}

        {/* Actions bar */}
        <div className="review-actions" onClick={(e) => e.stopPropagation()}>
          {isOpen && isSuggestion && (
            <>
              {hasValidReplacement && (
                <>
                  <button
                    className="btn btn-sm btn-review-accept"
                    disabled={
                      isBusy ||
                      mergeActive ||
                      item.outdated ||
                      !item.resolvedAnchor ||
                      item.resolvedAnchor.ambiguous
                    }
                    title={
                      mergeActive
                        ? "Resolve inline merge conflicts before accepting suggestions"
                        : item.outdated
                          ? "Cannot auto-apply: quoted text changed in document"
                          : item.resolvedAnchor?.ambiguous
                            ? "Cannot auto-apply: quote matches multiple passages without context hints"
                            : "Apply this suggested edit (Ctrl+Z to undo & reopen)"
                    }
                    onClick={() =>
                      void runAction(item.id, () => onAcceptSuggestion(item, item.replacement!))
                    }
                  >
                    <Check size={12} />
                    {item.replacement === "" ? "Accept Deletion" : "Accept"}
                  </button>

                  {item.alternatives?.map((alt, idx) => (
                    <button
                      key={idx}
                      className="btn btn-sm"
                      disabled={
                        isBusy ||
                        mergeActive ||
                        item.outdated ||
                        !item.resolvedAnchor ||
                        item.resolvedAnchor.ambiguous
                      }
                      title={
                        mergeActive
                          ? "Resolve inline merge conflicts before accepting suggestions"
                          : item.resolvedAnchor?.ambiguous
                            ? "Cannot auto-apply: quote matches multiple passages without context hints"
                            : `Apply alternative replacement: "${alt}"`
                      }
                      onClick={() =>
                        void runAction(item.id, () => onAcceptSuggestion(item, alt))
                      }
                    >
                      <Check size={11} />
                      {alt.length > 26 ? `“${alt.slice(0, 23)}…”` : `“${alt}”`}
                    </button>
                  ))}
                </>
              )}

              <button
                className="btn btn-sm btn-ghost"
                disabled={isBusy}
                onClick={() => void runAction(item.id, () => onRejectSuggestion(item))}
                title="Reject this suggestion without editing the document"
              >
                <X size={12} />
                Reject
              </button>
            </>
          )}

          {isOpen && !isSuggestion && (
            <button
              className="btn btn-sm btn-review-accept"
              disabled={isBusy}
              onClick={() => void runAction(item.id, () => onResolveComment(item))}
              title="Mark this comment as resolved"
            >
              <CheckCheck size={12} />
              Resolve
            </button>
          )}

          {!isOpen && (
            <button
              className="btn btn-sm"
              disabled={isBusy}
              onClick={() => void runAction(item.id, () => onReopenItem(item))}
              title="Reopen this review item"
            >
              <RotateCcw size={11} />
              Reopen
            </button>
          )}

          <button
            className={`btn btn-sm btn-ghost ${replyOpen ? "active" : ""}`}
            disabled={isBusy}
            onClick={() => setReplyOpenId(replyOpen ? null : item.id)}
            title="Reply to this thread"
          >
            <Reply size={12} />
            Reply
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

        {/* Inline reply composer */}
        {replyOpen && (
          <form
            className="review-reply-form"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendReply(item);
            }}
          >
            <input
              className="input"
              autoFocus
              placeholder="Add a reply (visible to agents on next pass)…"
              value={replyDrafts[item.id] ?? ""}
              onChange={(e) =>
                setReplyDrafts((prev) => ({ ...prev, [item.id]: e.target.value }))
              }
            />
            <button
              type="submit"
              className="btn btn-sm btn-primary"
              disabled={isBusy || !(replyDrafts[item.id] ?? "").trim()}
            >
              <Send size={11} />
              Send
            </button>
          </form>
        )}
      </div>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div className="pane-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
          <button
            className={`btn btn-sm ${statusFilter === "open" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setStatusFilter("open")}
          >
            Open ({counts.open})
          </button>
          <button
            className={`btn btn-sm ${statusFilter === "resolved" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setStatusFilter("resolved")}
          >
            Resolved ({counts.resolved})
          </button>
          <button
            className={`btn btn-sm ${statusFilter === "all" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setStatusFilter("all")}
          >
            All ({items.length})
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
          {navigableItems.length > 0 && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: 1 }}>
              <button
                className="btn btn-sm btn-icon btn-ghost"
                onClick={() => stepAnchored("prev")}
                title="Previous anchored item"
              >
                <ChevronUp size={13} />
              </button>
              <button
                className="btn btn-sm btn-icon btn-ghost"
                onClick={() => stepAnchored("next")}
                title="Next anchored item"
              >
                <ChevronDown size={13} />
              </button>
            </div>
          )}

          <button
            className={`btn btn-sm ${showOverlays ? "" : "btn-ghost"}`}
            onClick={onToggleOverlays}
            title={
              showOverlays
                ? "Hide inline comment highlights and suggestion previews in editor"
                : "Show inline comment highlights and suggestion previews in editor"
            }
          >
            {showOverlays ? <Eye size={12} /> : <EyeOff size={12} />}
            Inline
          </button>

          <button
            className="btn btn-sm btn-primary"
            onClick={openNewCommentComposer}
            disabled={!docPath}
            title="Add a comment (anchors to current editor selection if any)"
          >
            <MessageSquarePlus size={12} />
            Comment
          </button>

          <button
            className="btn btn-sm btn-icon btn-ghost"
            onClick={onRefresh}
            disabled={loading}
            title="Reload reviews from .betwix/reviews/"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {/* Sub-filter bar: kind + category chips */}
      {statusScoped.length > 0 && (
        <div className="review-filter-bar">
          <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
            <button
              className={`review-chip ${kindFilter === "all" ? "active" : ""}`}
              onClick={() => setKindFilter("all")}
            >
              All
            </button>
            <button
              className={`review-chip ${kindFilter === "suggestion" ? "active" : ""}`}
              onClick={() => setKindFilter("suggestion")}
            >
              Suggestions ({statusScoped.filter((i) => i.kind === "suggestion").length})
            </button>
            <button
              className={`review-chip ${kindFilter === "comment" ? "active" : ""}`}
              onClick={() => setKindFilter("comment")}
            >
              Comments ({statusScoped.filter((i) => i.kind === "comment").length})
            </button>
            {statusScoped.some((i) => i.severity === "high") && (
              <button
                className={`review-chip high ${kindFilter === "high" ? "active" : ""}`}
                onClick={() => setKindFilter("high")}
              >
                High Priority ({statusScoped.filter((i) => i.severity === "high").length})
              </button>
            )}

            {categories.length > 1 && (
              <select
                className="review-cat-select"
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                title="Filter by category"
              >
                <option value="all">All categories</option>
                {categories.map(([cat, cnt]) => (
                  <option key={cat} value={cat}>
                    {cat} ({cnt})
                  </option>
                ))}
              </select>
            )}
          </div>

          {counts.resolved > 0 && (
            <button
              className="btn btn-sm btn-ghost"
              style={{ fontSize: 11, color: "var(--muted)" }}
              onClick={() => void onClearResolved()}
              title="Permanently remove all accepted, rejected, and resolved items"
            >
              Clear Resolved ({counts.resolved})
            </button>
          )}
        </div>
      )}

      <div className="panel-scroll">
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--muted)" }}>
          <span>
            {docPath ? `.betwix/reviews/${docPath}.json` : "No document selected"} · Individual
            approval per suggestion
          </span>
        </div>

        {parseError && (
          <div className="callout err" style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
            <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <strong>Could not parse review file</strong>
              <div style={{ marginTop: 3, fontSize: 11.5 }}>{parseError}</div>
              <div style={{ marginTop: 3, fontSize: 11, opacity: 0.85 }}>
                Mutations are paused to protect the file from data loss. Fix the JSON syntax and
                click Refresh.
              </div>
            </div>
          </div>
        )}

        {mergeActive && (
          <div className="callout warn" style={{ fontSize: 11.5 }}>
            Inline merge is active — review overlays and Accept buttons are paused until merge
            conflicts are resolved.
          </div>
        )}

        {/* New comment composer */}
        {showComposer && (
          <form className="review-composer" onSubmit={handleSubmitComment}>
            <div className="review-card-header">
              <strong style={{ fontSize: 12 }}>
                {composerAnchor ? "New Anchored Comment" : "New Document Comment"}
              </strong>
              <button
                type="button"
                className="btn btn-sm btn-ghost btn-icon"
                onClick={() => setShowComposer(false)}
              >
                <X size={13} />
              </button>
            </div>
            {composerAnchor ? (
              <div className="review-quote-box" style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <span>“{truncateQuote(composerAnchor.quote, 120)}”</span>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  style={{ padding: "0 5px", fontSize: 10.5 }}
                  onClick={() => setComposerAnchor(null)}
                >
                  Unanchor
                </button>
              </div>
            ) : (
              <span style={{ fontSize: 11, color: "var(--muted)" }}>
                Tip: select text in the editor before clicking Comment to anchor to a specific
                passage.
              </span>
            )}
            <input
              className="input"
              placeholder="Title (optional)"
              value={composerTitle}
              onChange={(e) => setComposerTitle(e.target.value)}
            />
            <textarea
              className="input"
              rows={3}
              autoFocus
              required
              placeholder="Write a note for yourself or an agent…"
              value={composerBody}
              onChange={(e) => setComposerBody(e.target.value)}
            />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowComposer(false)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-sm btn-primary"
                disabled={composerSubmitting || !composerBody.trim()}
              >
                {composerSubmitting ? "Saving…" : "Add Comment"}
              </button>
            </div>
          </form>
        )}

        {/* Empty states */}
        {!parseError && filtered.length === 0 && !loading && !showComposer && (
          <div className="callout ok" style={{ display: "flex", alignItems: "flex-start", gap: 9 }}>
            <Sparkles size={15} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              {items.length === 0 ? (
                <>
                  <strong>No agent reviews or comments on this file yet.</strong>
                  <div style={{ marginTop: 4, fontSize: 11.5, opacity: 0.9 }}>
                    Ask an agent in your blog repo to review this post — its comments and
                    individual suggested edits will appear here and inline in the editor
                    automatically.
                  </div>
                </>
              ) : statusFilter === "open" && counts.open === 0 ? (
                <>
                  <strong>All review items resolved!</strong>{" "}
                  <span>Switch to Resolved ({counts.resolved}) to view history or reopen items.</span>
                </>
              ) : (
                <span>No review items match the current filter.</span>
              )}
            </div>
          </div>
        )}

        {/* Overall / document-level comments */}
        {docLevelItems.length > 0 && (
          <div className="review-section">
            <div className="review-section-label">
              Document Feedback ({docLevelItems.length})
            </div>
            {docLevelItems.map(renderCard)}
          </div>
        )}

        {/* Anchored comments & suggestions */}
        {anchoredItems.length > 0 && (
          <div className="review-section">
            {docLevelItems.length > 0 && (
              <div className="review-section-label">
                Inline Comments &amp; Suggestions ({anchoredItems.length})
              </div>
            )}
            {anchoredItems.map(renderCard)}
          </div>
        )}
      </div>
    </div>
  );
};
