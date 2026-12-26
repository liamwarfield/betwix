import { useCallback, useMemo, useRef, useState } from "react";
import type { ChangeDesc } from "@codemirror/state";
import type {
  BlogDocument,
  CreateReviewItemInput,
  DocumentReviewsSummary,
  ResolvedReviewItem,
  ReviewItem,
} from "../shared/types";
import {
  buildResolvedAnchorFromRange,
  resolveReviewAnchor,
  resolveReviewItems,
} from "../shared/reviewAnchor";
import { api } from "./api";
import type { EditorHandle } from "./components/EditorPane";

interface UseReviewsParams {
  activeDoc: BlogDocument | null;
  activeDocRef: React.RefObject<BlogDocument | null>;
  content: string;
  contentRef: React.RefObject<string>;
  editorRef: React.RefObject<EditorHandle | null>;
  activeConflictTotalRef: React.RefObject<number>;
  showToast: (msg: string) => void;
  openReviewsTab: () => void;
}

export function useReviews({
  activeDoc,
  activeDocRef,
  content,
  contentRef,
  editorRef,
  activeConflictTotalRef,
  showToast,
  openReviewsTab,
}: UseReviewsParams) {
  const [reviewState, setReviewState] = useState<{
    path: string | null;
    items: ReviewItem[];
    parseError?: string;
  }>({ path: null, items: [] });
  const [liveCommentSpans, setLiveCommentSpans] = useState<
    Record<string, { from: number; to: number }>
  >({});
  const [loading, setLoading] = useState(false);
  const [summaries, setSummaries] = useState<Record<string, DocumentReviewsSummary>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectionNonce, setSelectionNonce] = useState(0);
  const [showOverlays, setShowOverlays] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem("betwix:showReviewOverlays");
      return saved === null ? true : saved === "true";
    } catch {
      return true;
    }
  });

  const reviewStateRef = useRef(reviewState);
  const liveCommentSpansRef = useRef(liveCommentSpans);
  const inFlightIdsRef = useRef<Set<string>>(new Set());
  reviewStateRef.current = reviewState;
  liveCommentSpansRef.current = liveCommentSpans;

  const activeItems = activeDoc && reviewState.path === activeDoc.path ? reviewState.items : [];
  const parseError = activeDoc && reviewState.path === activeDoc.path ? reviewState.parseError : undefined;

  const resolvedReviews = useMemo(() => {
    const base = resolveReviewItems(content, activeItems);
    if (Object.keys(liveCommentSpans).length === 0) return base;
    return base.map((item) => {
      if (item.kind !== "comment" || item.status !== "open" || !item.anchor?.quote) return item;
      const live = liveCommentSpans[item.id];
      const mapped = live ? buildResolvedAnchorFromRange(content, live.from, live.to) : null;
      return mapped ? { ...item, resolvedAnchor: mapped, outdated: false } : item;
    });
  }, [content, activeItems, liveCommentSpans]);

  const openCount = useMemo(
    () => resolvedReviews.filter((r) => r.status === "open").length,
    [resolvedReviews]
  );
  const openHighCount = useMemo(
    () => resolvedReviews.filter((r) => r.status === "open" && r.severity === "high").length,
    [resolvedReviews]
  );

  const setForPath = useCallback((docPath: string, items: ReviewItem[], err?: string) => {
    if (activeDocRef.current?.path !== docPath) return;
    setReviewState({ path: docPath, items, parseError: err });
    const resolved = resolveReviewItems(editorRef.current?.getDocText() ?? contentRef.current, items);
    setLiveCommentSpans((prev) => {
      const next: Record<string, { from: number; to: number }> = {};
      for (const it of resolved) {
        if (it.kind !== "comment" || it.status !== "open" || !it.anchor?.quote) continue;
        if (prev[it.id]) next[it.id] = prev[it.id];
        else if (it.resolvedAnchor) next[it.id] = { from: it.resolvedAnchor.from, to: it.resolvedAnchor.to };
      }
      return next;
    });
  }, [activeDocRef, contentRef, editorRef]);

  const refreshSummaries = useCallback(async () => {
    try {
      const res = await api.getReviewSummaries();
      const map: Record<string, DocumentReviewsSummary> = {};
      for (const s of res.summaries) map[s.documentPath] = s;
      setSummaries(map);
    } catch {
      // ignore
    }
  }, []);

  const refreshDoc = useCallback(async (relPath: string) => {
    setLoading(true);
    try {
      const res = await api.getDocumentReviews(relPath);
      setForPath(relPath, res.items, res.parseError);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [setForPath]);

  const resetForDoc = useCallback((relPath: string, fetchNow = true) => {
    setSelectedId(null);
    setReviewState({ path: relPath, items: [] });
    setLiveCommentSpans({});
    if (fetchNow) {
      void api
        .getDocumentReviews(relPath)
        .then((res) => setForPath(relPath, res.items, res.parseError))
        .catch(() => setForPath(relPath, []));
    }
  }, [setForPath]);

  const mapCommentSpans = useCallback((nextText: string, changes?: ChangeDesc, isFullReplace?: boolean) => {
    if (!changes || changes.empty) return;
    if (isFullReplace) {
      const curItems =
        activeDocRef.current && reviewStateRef.current.path === activeDocRef.current.path
          ? reviewStateRef.current.items
          : [];
      const reseeded: Record<string, { from: number; to: number }> = {};
      for (const it of resolveReviewItems(nextText, curItems)) {
        if (it.kind === "comment" && it.status === "open" && it.resolvedAnchor) {
          reseeded[it.id] = { from: it.resolvedAnchor.from, to: it.resolvedAnchor.to };
        }
      }
      setLiveCommentSpans(reseeded);
      return;
    }
    setLiveCommentSpans((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      const next: Record<string, { from: number; to: number }> = {};
      let changed = false;
      for (const id of keys) {
        const span = prev[id];
        const nextFrom = changes.mapPos(span.from, 1);
        const nextTo = changes.mapPos(span.to, -1);
        if (nextFrom < nextTo) {
          next[id] = { from: nextFrom, to: nextTo };
          if (nextFrom !== span.from || nextTo !== span.to) changed = true;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeDocRef]);

  const syncCommentAnchorsOnSave = useCallback((docPath: string, savedText: string) => {
    const curState = reviewStateRef.current;
    if (curState.path !== docPath) return;
    const savedLf = savedText.replace(/\r\n?/g, "\n");
    const spans = liveCommentSpansRef.current;
    const updates: Array<{ id: string; anchor: { quote: string; before?: string; after?: string; lineHint: number } }> = [];
    for (const it of curState.items) {
      if (it.kind !== "comment" || it.status !== "open" || !it.anchor?.quote) continue;
      const span = spans[it.id];
      const mapped = span ? buildResolvedAnchorFromRange(savedLf, span.from, span.to) : null;
      if (!mapped || (mapped.matchedText === it.anchor.quote && mapped.line === it.anchor.lineHint)) continue;
      const before = savedLf.slice(Math.max(0, mapped.from - 24), mapped.from);
      const after = savedLf.slice(mapped.to, Math.min(savedLf.length, mapped.to + 24));
      updates.push({
        id: it.id,
        anchor: { quote: mapped.matchedText, ...(before ? { before } : {}), ...(after ? { after } : {}), lineHint: mapped.line },
      });
    }
    if (updates.length === 0) return;
    void (async () => {
      let latest: ReviewItem[] | null = null;
      for (const u of updates) {
        try {
          latest = (await api.updateReviewItem(docPath, u.id, { anchor: u.anchor })).items;
        } catch {
          // ignore
        }
      }
      if (latest) setForPath(docPath, latest);
    })();
  }, [setForPath]);

  const toggleOverlays = useCallback(() => {
    setShowOverlays((v) => {
      const next = !v;
      try {
        localStorage.setItem("betwix:showReviewOverlays", String(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const selectFromEditor = useCallback((id: string, openPanel = false) => {
    setSelectedId(id);
    if (openPanel) {
      openReviewsTab();
      setSelectionNonce((n) => n + 1);
    }
  }, [openReviewsTab]);

  const selectCard = useCallback((item: ResolvedReviewItem, opts?: { focusEditor?: boolean }) => {
    setSelectedId(item.id);
    if (item.resolvedAnchor) {
      editorRef.current?.scrollToRange(item.resolvedAnchor.from, item.resolvedAnchor.to, opts?.focusEditor ?? true);
    }
  }, [editorRef]);

  const mutateStatus = useCallback(
    async (item: ResolvedReviewItem, status: "rejected" | "resolved" | "open", verb: string) => {
      const cur = activeDocRef.current;
      if (!cur || inFlightIdsRef.current.has(item.id)) return;
      inFlightIdsRef.current.add(item.id);
      try {
        const res = await api.updateReviewItem(cur.path, item.id, { status });
        setForPath(cur.path, res.items, res.parseError);
        void refreshSummaries();
      } catch (err) {
        showToast(`Failed to ${verb}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        inFlightIdsRef.current.delete(item.id);
      }
    },
    [activeDocRef, refreshSummaries, setForPath, showToast]
  );

  const acceptSuggestion = useCallback(async (item: ResolvedReviewItem, replacementText: string) => {
    const cur = activeDocRef.current;
    if (!cur || inFlightIdsRef.current.has(item.id)) return;
    if (activeConflictTotalRef.current > 0) {
      showToast("Resolve active merge conflicts before accepting suggestions");
      return;
    }
    const state = reviewStateRef.current;
    const liveItem = state.path === cur.path ? state.items.find((i) => i.id === item.id) : undefined;
    if (!liveItem || liveItem.status !== "open" || liveItem.kind !== "suggestion") return;

    const getLiveText = () => editorRef.current?.getDocText() ?? contentRef.current.replace(/\r\n?/g, "\n");
    const preAnchor = resolveReviewAnchor(getLiveText(), liveItem.anchor);
    if (!preAnchor) {
      showToast("Cannot apply suggestion: quoted text no longer matches document");
      return;
    }
    if (preAnchor.ambiguous) {
      showToast("Ambiguous anchor — quote matches multiple passages; apply manually or add context");
      return;
    }

    const normalized = replacementText.replace(/\r\n?/g, "\n");
    inFlightIdsRef.current.add(item.id);
    try {
      const res = await api.updateReviewItem(cur.path, liveItem.id, {
        status: "accepted",
        appliedReplacement: normalized,
      });

      const docSwitched = activeDocRef.current?.path !== cur.path;
      const postAnchor = docSwitched ? null : resolveReviewAnchor(getLiveText(), liveItem.anchor);
      if (docSwitched || activeConflictTotalRef.current > 0 || !postAnchor || postAnchor.ambiguous) {
        try {
          const reopened = await api.updateReviewItem(cur.path, liveItem.id, { status: "open" });
          if (!docSwitched) setForPath(cur.path, reopened.items, reopened.parseError);
          void refreshSummaries();
          showToast(
            docSwitched
              ? "Cancelled applying suggestion because you switched files"
              : activeConflictTotalRef.current > 0
                ? "Skipped applying suggestion because an inline merge became active"
                : "Skipped applying suggestion because the passage changed during save"
          );
        } catch (reopenErr) {
          showToast(`Skipped applying suggestion, and reopening it failed: ${reopenErr instanceof Error ? reopenErr.message : String(reopenErr)}`);
        }
        return;
      }

      editorRef.current?.applyReviewSuggestion(postAnchor.from, postAnchor.to, normalized, {
        id: liveItem.id,
        docPath: cur.path,
      });
      setForPath(cur.path, res.items, res.parseError);
      void refreshSummaries();
      showToast("Accepted suggestion — save to write file (Ctrl+Z undoes & reopens)");
    } catch (err) {
      showToast(`Failed to accept suggestion: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      inFlightIdsRef.current.delete(item.id);
    }
  }, [activeConflictTotalRef, activeDocRef, contentRef, editorRef, refreshSummaries, setForPath, showToast]);

  const onUndoAccepted = useCallback((id: string, docPath: string) => {
    void api
      .updateReviewItem(docPath, id, { status: "open" })
      .then((res) => {
        setForPath(docPath, res.items, res.parseError);
        void refreshSummaries();
        showToast("Undid accepted suggestion and reopened it");
      })
      .catch((err) => showToast(`Undid edit, but failed to reopen suggestion: ${err instanceof Error ? err.message : String(err)}`));
  }, [refreshSummaries, setForPath, showToast]);

  const onRedoAccepted = useCallback((id: string, docPath: string, appliedReplacement: string) => {
    void api
      .updateReviewItem(docPath, id, { status: "accepted", appliedReplacement })
      .then((res) => {
        setForPath(docPath, res.items, res.parseError);
        void refreshSummaries();
      })
      .catch((err) => showToast(`Redid edit, but failed to mark suggestion accepted: ${err instanceof Error ? err.message : String(err)}`));
  }, [refreshSummaries, setForPath, showToast]);

  const deleteItem = useCallback(async (item: ResolvedReviewItem) => {
    const cur = activeDocRef.current;
    if (!cur || inFlightIdsRef.current.has(item.id)) return;
    inFlightIdsRef.current.add(item.id);
    try {
      const res = await api.deleteReviewItem(cur.path, item.id);
      setForPath(cur.path, res.items, res.parseError);
      if (selectedId === item.id) setSelectedId(null);
      void refreshSummaries();
    } catch (err) {
      showToast(`Failed to delete item: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      inFlightIdsRef.current.delete(item.id);
    }
  }, [activeDocRef, refreshSummaries, selectedId, setForPath, showToast]);

  const replyItem = useCallback(async (item: ResolvedReviewItem, text: string): Promise<boolean> => {
    const cur = activeDocRef.current;
    if (!cur) return false;
    try {
      const res = await api.addReviewReply(cur.path, item.id, text, "Liam");
      setForPath(cur.path, res.items, res.parseError);
      return true;
    } catch (err) {
      showToast(`Failed to add reply: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }, [activeDocRef, setForPath, showToast]);

  const createComment = useCallback(async (input: CreateReviewItemInput): Promise<boolean> => {
    const cur = activeDocRef.current;
    if (!cur) return false;
    try {
      const res = await api.addReviewItems(cur.path, [input]);
      setForPath(cur.path, res.items);
      if (res.created[0]) setSelectedId(res.created[0].id);
      void refreshSummaries();
      showToast("Added comment");
      return true;
    } catch (err) {
      showToast(`Failed to add comment: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }, [activeDocRef, refreshSummaries, setForPath, showToast]);

  const clearResolved = useCallback(async () => {
    const cur = activeDocRef.current;
    if (!cur) return;
    try {
      const res = await api.clearResolvedReviews(cur.path);
      setForPath(cur.path, res.items, res.parseError);
      void refreshSummaries();
      showToast("Cleared resolved review items");
    } catch (err) {
      showToast(`Failed to clear resolved items: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [activeDocRef, refreshSummaries, setForPath, showToast]);

  return {
    resolvedReviews,
    parseError,
    loading,
    summaries,
    selectedId,
    selectionNonce,
    showOverlays,
    openCount,
    openHighCount,
    refreshSummaries,
    refreshDoc,
    resetForDoc,
    mapCommentSpans,
    syncCommentAnchorsOnSave,
    toggleOverlays,
    selectFromEditor,
    selectCard,
    acceptSuggestion,
    rejectSuggestion: (item: ResolvedReviewItem) => mutateStatus(item, "rejected", "reject suggestion"),
    resolveComment: (item: ResolvedReviewItem) => mutateStatus(item, "resolved", "resolve comment"),
    reopenItem: (item: ResolvedReviewItem) => mutateStatus(item, "open", "reopen item"),
    deleteItem,
    replyItem,
    createComment,
    clearResolved,
    onUndoAccepted,
    onRedoAccepted,
  };
}
