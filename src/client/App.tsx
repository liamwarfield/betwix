import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Cloud,
  Eye,
  GitBranch,
  MessageSquareText,
  Settings,
  SpellCheck,
} from "lucide-react";
import type {
  BlogDocument,
  BlogFileSummary,
  CreateReviewItemInput,
  DocumentReviewsSummary,
  FileWatchEvent,
  GrammarLint,
  MediaInventory,
  PublicConfig,
  ResolvedReviewItem,
  ReviewItem,
  TwylaStatus,
} from "../shared/types";
import type { ChangeDesc } from "@codemirror/state";
import {
  buildResolvedAnchorFromRange,
  resolveReviewAnchor,
  resolveReviewItems,
} from "../shared/reviewAnchor";
import { api, SaveConflictError } from "./api";
import { EditorPane, type EditorHandle } from "./components/EditorPane";
import { MediaPanel } from "./components/MediaPanel";
import { PreviewPane } from "./components/PreviewPane";
import { ProofreadPanel } from "./components/ProofreadPanel";
import { ReviewsPanel } from "./components/ReviewsPanel";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { WorkflowModal } from "./components/WorkflowModal";

type RightTab = "preview" | "proofread" | "reviews" | "media";

export const App: React.FC = () => {
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [files, setFiles] = useState<BlogFileSummary[]>([]);
  const [activeDoc, setActiveDoc] = useState<BlogDocument | null>(null);
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [autoSave, setAutoSave] = useState<boolean>(() => {
    try {
      return localStorage.getItem("betwix:autoSave") === "true";
    } catch {
      return false;
    }
  });
  const [wrapping, setWrapping] = useState(false);

  const [rightTab, setRightTab] = useState<RightTab>("preview");
  const [twylaStatus, setTwylaStatus] = useState<TwylaStatus>({
    running: false,
    port: 1112,
    state: "starting",
    pagesCount: null,
    assetsCount: null,
    lastBuildText: null,
    errorText: null,
    logs: [],
  });

  // Grammar state
  const [lints, setLints] = useState<GrammarLint[]>([]);
  const [lintLoading, setLintLoading] = useState(false);
  const [lintEngines, setLintEngines] = useState<string[]>([]);
  const [lintDurationMs, setLintDurationMs] = useState(0);
  const [lintWarning, setLintWarning] = useState<string | undefined>();

  // Media / R2 state
  const [mediaInventory, setMediaInventory] = useState<MediaInventory | null>(null);
  const [mediaLoading, setMediaLoading] = useState(false);

  // Agent Reviews (Google Docs-style comments & suggested changes)
  const [reviewState, setReviewState] = useState<{
    path: string | null;
    items: ReviewItem[];
    parseError?: string;
  }>({ path: null, items: [] });
  // Live CodeMirror-mapped character ranges for open comments so edits inside/around a
  // commented passage keep the comment anchored (Google Docs behavior) instead of detaching it.
  const [liveCommentSpans, setLiveCommentSpans] = useState<
    Record<string, { from: number; to: number }>
  >({});
  const [reviewsLoading, setReviewsLoading] = useState(false);
  const [reviewSummaries, setReviewSummaries] = useState<Record<string, DocumentReviewsSummary>>({});
  const [selectedReviewId, setSelectedReviewId] = useState<string | null>(null);
  const [reviewSelectionNonce, setReviewSelectionNonce] = useState(0);
  const [showReviewOverlays, setShowReviewOverlays] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem("betwix:showReviewOverlays");
      return saved === null ? true : saved === "true";
    } catch {
      return true;
    }
  });

  // External disk change & inline VS Code merge state
  const [externalDiskDoc, setExternalDiskDoc] = useState<BlogDocument | null>(null);
  const [mergingExternal, setMergingExternal] = useState(false);
  const [preMergeContent, setPreMergeContent] = useState<string | null>(null);
  const [mergeTargetDiskDoc, setMergeTargetDiskDoc] = useState<BlogDocument | null>(null);
  const [activeConflictTotal, setActiveConflictTotal] = useState(0);

  // Modals & toast
  const [showSettings, setShowSettings] = useState(false);
  const [showWorkflow, setShowWorkflow] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Resizable editor/preview split (percentage of .panes width)
  const [splitPercent, setSplitPercent] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("betwix:splitPercent"));
      if (Number.isFinite(saved) && saved >= 20 && saved <= 80) return saved;
    } catch {
      // ignore
    }
    return 50;
  });
  const [draggingSplit, setDraggingSplit] = useState(false);
  const panesRef = useRef<HTMLDivElement | null>(null);

  const editorRef = useRef<EditorHandle | null>(null);
  const activeDocRef = useRef<BlogDocument | null>(null);
  const contentRef = useRef(content);
  const savedContentRef = useRef(savedContent);
  const reviewStateRef = useRef(reviewState);
  const liveCommentSpansRef = useRef(liveCommentSpans);
  const activeConflictTotalRef = useRef(activeConflictTotal);
  const inFlightReviewIdsRef = useRef<Set<string>>(new Set());
  activeDocRef.current = activeDoc;
  contentRef.current = content;
  savedContentRef.current = savedContent;
  reviewStateRef.current = reviewState;
  liveCommentSpansRef.current = liveCommentSpans;
  activeConflictTotalRef.current = activeConflictTotal;

  const dirty = activeDoc !== null && content !== savedContent;

  const activeRawReviews =
    activeDoc && reviewState.path === activeDoc.path ? reviewState.items : [];
  const activeReviewParseError =
    activeDoc && reviewState.path === activeDoc.path ? reviewState.parseError : undefined;

  const resolvedReviews = useMemo(() => {
    const base = resolveReviewItems(content, activeRawReviews);
    if (Object.keys(liveCommentSpans).length === 0) return base;
    return base.map((item) => {
      if (item.kind !== "comment" || item.status !== "open" || !item.anchor?.quote) {
        return item;
      }
      const live = liveCommentSpans[item.id];
      if (!live) return item;
      const mapped = buildResolvedAnchorFromRange(content, live.from, live.to);
      if (!mapped) return item;
      return {
        ...item,
        resolvedAnchor: mapped,
        outdated: false,
      };
    });
  }, [content, activeRawReviews, liveCommentSpans]);

  const openReviewCount = useMemo(
    () => resolvedReviews.filter((r) => r.status === "open").length,
    [resolvedReviews]
  );

  const openHighReviewCount = useMemo(
    () => resolvedReviews.filter((r) => r.status === "open" && r.severity === "high").length,
    [resolvedReviews]
  );

  const startSplitDrag = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setDraggingSplit(true);
    const panesEl = panesRef.current;
    if (!panesEl) return;

    const onMove = (ev: MouseEvent) => {
      const rect = panesEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((ev.clientX - rect.left) / rect.width) * 100;
      const clamped = Math.max(22, Math.min(78, pct));
      setSplitPercent(clamped);
    };
    const onUp = () => {
      setDraggingSplit(false);
      document.body.style.cursor = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    document.body.style.cursor = "col-resize";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("betwix:splitPercent", String(Math.round(splitPercent * 10) / 10));
    } catch {
      // ignore
    }
  }, [splitPercent]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(t);
  }, [toast]);

  const refreshFiles = useCallback(async () => {
    const res = await api.listFiles();
    setFiles(res.files);
    return res.files;
  }, []);

  const refreshMedia = useCallback(async () => {
    setMediaLoading(true);
    try {
      const inv = await api.getMedia(true);
      setMediaInventory(inv);
    } catch (err) {
      showToast(`Media scan failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setMediaLoading(false);
    }
  }, [showToast]);

  const refreshReviewSummaries = useCallback(async () => {
    try {
      const res = await api.getReviewSummaries();
      const map: Record<string, DocumentReviewsSummary> = {};
      for (const s of res.summaries) {
        map[s.documentPath] = s;
      }
      setReviewSummaries(map);
    } catch {
      // ignore
    }
  }, []);

  const setReviewsForPath = useCallback(
    (docPath: string, items: ReviewItem[], parseError?: string) => {
      if (activeDocRef.current?.path !== docPath) return;
      setReviewState({ path: docPath, items, parseError });
      // Seed live mapped spans for any open anchored comment that doesn't have one yet
      const docText = editorRef.current?.getDocText() ?? contentRef.current;
      const resolved = resolveReviewItems(docText, items);
      setLiveCommentSpans((prev) => {
        const next: Record<string, { from: number; to: number }> = {};
        for (const it of resolved) {
          if (it.kind !== "comment" || it.status !== "open" || !it.anchor?.quote) continue;
          if (prev[it.id]) {
            next[it.id] = prev[it.id];
          } else if (it.resolvedAnchor) {
            next[it.id] = { from: it.resolvedAnchor.from, to: it.resolvedAnchor.to };
          }
        }
        return next;
      });
    },
    []
  );

  const handleEditorChange = useCallback(
    (nextText: string, changes?: ChangeDesc, isFullReplace?: boolean) => {
      setContent(nextText);
      if (!changes || changes.empty) return;
      if (isFullReplace) {
        // Re-seed from fresh resolution after full-document operations like Wrap 80 or Reload
        const curItems =
          activeDocRef.current && reviewStateRef.current.path === activeDocRef.current.path
            ? reviewStateRef.current.items
            : [];
        const resolved = resolveReviewItems(nextText, curItems);
        const reseeded: Record<string, { from: number; to: number }> = {};
        for (const it of resolved) {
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
          // Map start forward on edge inserts (assoc=1) and end backward on trailing inserts
          // (assoc=-1) while expanding naturally when typing inside the commented range.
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
    },
    []
  );

  const refreshDocReviews = useCallback(
    async (relPath: string) => {
      setReviewsLoading(true);
      try {
        const res = await api.getDocumentReviews(relPath);
        setReviewsForPath(relPath, res.items, res.parseError);
      } catch {
        // ignore
      } finally {
        setReviewsLoading(false);
      }
    },
    [setReviewsForPath]
  );

  const openFile = useCallback(
    async (relPath: string) => {
      try {
        const doc = await api.readFile(relPath);
        setActiveDoc(doc);
        activeDocRef.current = doc;
        setContent(doc.content);
        setSavedContent(doc.content);
        setExternalDiskDoc(null);
        setPreMergeContent(null);
        setMergeTargetDiskDoc(null);
        setActiveConflictTotal(0);
        setSelectedReviewId(null);
        setReviewState({ path: relPath, items: [] });
        setLiveCommentSpans({});
        void api
          .getDocumentReviews(relPath)
          .then((res) => {
            setReviewsForPath(relPath, res.items, res.parseError);
          })
          .catch(() => {
            setReviewsForPath(relPath, []);
          });
      } catch (err) {
        showToast(`Failed to open ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [setReviewsForPath, showToast]
  );

  const checkActiveFileFromDisk = useCallback(async () => {
    const cur = activeDocRef.current;
    if (!cur) return;
    try {
      const diskDoc = await api.readFile(cur.path);
      if (activeDocRef.current?.path !== cur.path) return;
      const currentSaved = savedContentRef.current;
      const currentEditor = contentRef.current;

      if (diskDoc.content === currentSaved) {
        return;
      }

      if (currentEditor === currentSaved) {
        editorRef.current?.replaceAllContent(diskDoc.content);
        setActiveDoc(diskDoc);
        setContent(diskDoc.content);
        setSavedContent(diskDoc.content);
        setExternalDiskDoc(null);
        setPreMergeContent(null);
        setMergeTargetDiskDoc(null);
        void refreshFiles();
        showToast(`Reloaded external changes to ${cur.path}`);
        return;
      }

      if (diskDoc.content === currentEditor) {
        setActiveDoc(diskDoc);
        setSavedContent(diskDoc.content);
        setExternalDiskDoc(null);
        return;
      }

      setExternalDiskDoc(diskDoc);
    } catch {
      // ignore transient read errors while external tool writes
    }
  }, [refreshFiles, showToast]);

  // Initial boot
  useEffect(() => {
    void api.getConfig().then(setConfig).catch(() => {});
    void refreshFiles().then((list) => {
      const firstPost = list.find((f) => f.category === "post") ?? list[0];
      if (firstPost) void openFile(firstPost.path);
    });
    void refreshMedia();
    void refreshReviewSummaries();

    // Live Twyla SSE stream
    const es = new EventSource("/api/twyla/events");
    es.onmessage = (ev) => {
      try {
        setTwylaStatus(JSON.parse(ev.data) as TwylaStatus);
      } catch {
        // ignore
      }
    };

    // Live filesystem watcher SSE stream for external/agent edits
    const fileEs = new EventSource("/api/files/events");
    fileEs.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data) as FileWatchEvent;
        if (data.type === "files_list_changed") {
          void refreshFiles();
        } else if (data.type === "file_changed") {
          void refreshFiles();
          if (data.path && data.path === activeDocRef.current?.path) {
            void checkActiveFileFromDisk();
          }
        } else if (data.type === "reviews_changed") {
          void refreshReviewSummaries();
          const curPath = activeDocRef.current?.path;
          if (curPath && (!data.path || data.path === curPath)) {
            void refreshDocReviews(curPath);
          }
        }
      } catch {
        // ignore
      }
    };

    const onWindowFocus = () => {
      void checkActiveFileFromDisk();
      void refreshReviewSummaries();
      if (activeDocRef.current?.path) {
        void refreshDocReviews(activeDocRef.current.path);
      }
    };
    window.addEventListener("focus", onWindowFocus);

    return () => {
      es.close();
      fileEs.close();
      window.removeEventListener("focus", onWindowFocus);
    };
  }, [
    refreshFiles,
    openFile,
    refreshMedia,
    refreshReviewSummaries,
    refreshDocReviews,
    checkActiveFileFromDisk,
  ]);

  // Save file (optimistic concurrency prevents clobbering external/agent edits)
  const handleSave = useCallback(async () => {
    if (!activeDoc || content === savedContent) return;
    if (activeConflictTotal > 0) {
      showToast("Resolve remaining inline merge blocks before saving");
      return;
    }
    if (externalDiskDoc) {
      showToast("File changed on disk — merge, reload, or click Keep Mine first");
      return;
    }
    setSaving(true);
    try {
      const updated = await api.saveFile(activeDoc.path, content, {
        expectedBaseContent: savedContent,
      });
      setActiveDoc(updated);
      setSavedContent(content);
      setExternalDiskDoc(null);
      setPreMergeContent(null);
      setMergeTargetDiskDoc(null);
      void refreshFiles();

      // Persist updated anchors for any open comments whose text was edited in-place,
      // so they stay anchored across page reloads and future agent passes.
      const savedLf = content.replace(/\r\n?/g, "\n");
      const curState = reviewStateRef.current;
      const spans = liveCommentSpansRef.current;
      if (curState.path === activeDoc.path) {
        const updates: Array<{ id: string; anchor: { quote: string; before?: string; after?: string; lineHint: number } }> = [];
        for (const it of curState.items) {
          if (it.kind !== "comment" || it.status !== "open" || !it.anchor?.quote) continue;
          const span = spans[it.id];
          if (!span) continue;
          const mapped = buildResolvedAnchorFromRange(savedLf, span.from, span.to);
          if (!mapped) continue;
          if (mapped.matchedText !== it.anchor.quote || mapped.line !== it.anchor.lineHint) {
            const before = savedLf.slice(Math.max(0, mapped.from - 24), mapped.from);
            const after = savedLf.slice(mapped.to, Math.min(savedLf.length, mapped.to + 24));
            updates.push({
              id: it.id,
              anchor: {
                quote: mapped.matchedText,
                ...(before ? { before } : {}),
                ...(after ? { after } : {}),
                lineHint: mapped.line,
              },
            });
          }
        }
        if (updates.length > 0) {
          const docPath = activeDoc.path;
          void (async () => {
            let latest: ReviewItem[] | null = null;
            for (const u of updates) {
              try {
                const res = await api.updateReviewItem(docPath, u.id, { anchor: u.anchor });
                latest = res.items;
              } catch {
                // ignore individual anchor sync errors
              }
            }
            if (latest) setReviewsForPath(docPath, latest);
          })();
        }
      }
    } catch (err) {
      if (err instanceof SaveConflictError) {
        setExternalDiskDoc(err.disk);
        showToast("Save paused: file changed on disk — review or merge changes");
      } else {
        showToast(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setSaving(false);
    }
  }, [activeDoc, content, savedContent, activeConflictTotal, externalDiskDoc, refreshFiles, showToast]);

  const handleOpenMerge = useCallback(async () => {
    if (!activeDoc || !externalDiskDoc) return;
    setMergingExternal(true);
    try {
      const res = await api.mergeFile({
        base: savedContent,
        ours: content,
        theirs: externalDiskDoc.content,
      });
      setPreMergeContent(content);
      setMergeTargetDiskDoc(externalDiskDoc);
      setExternalDiskDoc(null);
      editorRef.current?.replaceAllContent(res.inlineContent);
      setContent(res.inlineContent);
      requestAnimationFrame(() => {
        editorRef.current?.scrollToConflict("first");
      });
      const total = res.conflictCount + res.cleanIncomingCount;
      if (total === 0) {
        setActiveDoc(externalDiskDoc);
        setSavedContent(externalDiskDoc.content);
        setPreMergeContent(null);
        setMergeTargetDiskDoc(null);
        showToast("Already identical to disk");
      } else {
        showToast(
          res.conflictCount > 0
            ? `Opened inline merge: ${res.conflictCount} conflict(s), ${res.cleanIncomingCount} incoming`
            : `Opened inline merge: ${res.cleanIncomingCount} incoming change(s) to review`
        );
      }
    } catch (err) {
      showToast(`Merge failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setMergingExternal(false);
    }
  }, [activeDoc, externalDiskDoc, savedContent, content, showToast]);

  const handleCancelMerge = useCallback(() => {
    if (preMergeContent === null) return;
    editorRef.current?.replaceAllContent(preMergeContent);
    setContent(preMergeContent);
    if (mergeTargetDiskDoc) {
      setExternalDiskDoc(mergeTargetDiskDoc);
    }
    setPreMergeContent(null);
    setMergeTargetDiskDoc(null);
    showToast("Cancelled inline merge");
  }, [preMergeContent, mergeTargetDiskDoc, showToast]);

  const handleConflictCountChange = useCallback(
    (counts: { total: number; conflicts: number; incoming: number }) => {
      setActiveConflictTotal((prev) => {
        if (prev > 0 && counts.total === 0 && mergeTargetDiskDoc) {
          // User finished resolving every inline block — rebase expected disk snapshot so Save succeeds cleanly
          setActiveDoc(mergeTargetDiskDoc);
          setSavedContent(mergeTargetDiskDoc.content);
          setPreMergeContent(null);
          setMergeTargetDiskDoc(null);
          showToast("All merge changes resolved — press Save when ready");
        }
        return counts.total;
      });
    },
    [mergeTargetDiskDoc, showToast]
  );

  const handleReloadExternal = useCallback(() => {
    if (!externalDiskDoc) return;
    editorRef.current?.replaceAllContent(externalDiskDoc.content);
    setActiveDoc(externalDiskDoc);
    setContent(externalDiskDoc.content);
    setSavedContent(externalDiskDoc.content);
    setExternalDiskDoc(null);
    setPreMergeContent(null);
    setMergeTargetDiskDoc(null);
    showToast(`Reloaded ${externalDiskDoc.path} from disk (Ctrl+Z to undo)`);
  }, [externalDiskDoc, showToast]);

  const handleKeepMineExternal = useCallback(() => {
    if (!externalDiskDoc) return;
    setSavedContent(externalDiskDoc.content);
    setExternalDiskDoc(null);
    setPreMergeContent(null);
    setMergeTargetDiskDoc(null);
    showToast("Kept your editor buffer — click Save to overwrite disk");
  }, [externalDiskDoc, showToast]);

  // Debounced auto-save when enabled (paused whenever an external conflict or inline merge is active)
  useEffect(() => {
    if (!autoSave || !dirty || externalDiskDoc || activeConflictTotal > 0) return;
    const t = setTimeout(() => {
      void handleSave();
    }, 550);
    return () => clearTimeout(t);
  }, [autoSave, dirty, externalDiskDoc, activeConflictTotal, content, handleSave]);

  // Debounced grammar check
  const runGrammarCheck = useCallback(
    async (text: string, filePath?: string) => {
      if (!filePath || !filePath.endsWith(".typ")) {
        setLints([]);
        return;
      }
      setLintLoading(true);
      try {
        const res = await api.checkGrammar(text, filePath);
        setLints(res.lints);
        setLintEngines(res.engines);
        setLintDurationMs(res.durationMs);
        setLintWarning(res.warning);
      } catch (err) {
        setLintWarning(err instanceof Error ? err.message : String(err));
      } finally {
        setLintLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    if (!activeDoc || activeConflictTotal > 0) {
      if (activeConflictTotal > 0) setLints([]);
      return;
    }
    const t = setTimeout(() => {
      void runGrammarCheck(content, activeDoc.path);
    }, 450);
    return () => clearTimeout(t);
  }, [content, activeDoc?.path, activeConflictTotal, runGrammarCheck]);

  const handleWrapLines = async () => {
    setWrapping(true);
    try {
      const res = await api.wrapLines(content);
      editorRef.current?.replaceAllContent(res.content);
      showToast("Wrapped prose lines to 80 columns (Ctrl+Z to undo)");
    } catch (err) {
      showToast(`Wrap failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setWrapping(false);
    }
  };

  const handleApplyLintFix = useCallback((lint: GrammarLint, insertText: string) => {
    editorRef.current?.applyReplacement(lint.from, lint.to, insertText);
  }, []);

  const handleAddWord = useCallback(
    async (word: string) => {
      await api.addDictionaryWord(word);
      showToast(`Added "${word}" to dictionary`);
      if (activeDoc) void runGrammarCheck(content, activeDoc.path);
    },
    [activeDoc, content, runGrammarCheck, showToast]
  );

  const handleIgnoreLint = useCallback(
    async (lint: GrammarLint) => {
      await api.ignoreLint(lint.problemText, lint.message);
      setLints((prev) => prev.filter((l) => l.id !== lint.id));
    },
    []
  );

  // --- Agent Review handlers ---
  const handleToggleReviewOverlays = useCallback(() => {
    setShowReviewOverlays((v) => {
      const next = !v;
      try {
        localStorage.setItem("betwix:showReviewOverlays", String(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const handleSelectReviewFromEditor = useCallback((id: string, openPanel = false) => {
    setSelectedReviewId(id);
    if (openPanel) {
      setRightTab("reviews");
      setReviewSelectionNonce((n) => n + 1);
    }
  }, []);

  const handleSelectReviewCard = useCallback(
    (item: ResolvedReviewItem, opts?: { focusEditor?: boolean }) => {
      setSelectedReviewId(item.id);
      if (item.resolvedAnchor) {
        editorRef.current?.scrollToRange(
          item.resolvedAnchor.from,
          item.resolvedAnchor.to,
          opts?.focusEditor ?? true
        );
      }
    },
    []
  );

  const handleAcceptReviewSuggestion = useCallback(
    async (item: ResolvedReviewItem, replacementText: string) => {
      const cur = activeDocRef.current;
      if (!cur) return;
      if (activeConflictTotalRef.current > 0) {
        showToast("Resolve active merge conflicts before accepting suggestions");
        return;
      }
      if (inFlightReviewIdsRef.current.has(item.id)) return;

      // Re-verify item is still open on the active doc and re-resolve against live CodeMirror text
      const state = reviewStateRef.current;
      const liveItem =
        state.path === cur.path ? state.items.find((i) => i.id === item.id) : undefined;
      if (!liveItem || liveItem.status !== "open" || liveItem.kind !== "suggestion") {
        return;
      }
      const liveDocText = editorRef.current?.getDocText() ?? contentRef.current.replace(/\r\n?/g, "\n");
      const freshAnchor = resolveReviewAnchor(liveDocText, liveItem.anchor);
      if (!freshAnchor) {
        showToast("Cannot apply suggestion: quoted text no longer matches document");
        return;
      }
      if (freshAnchor.ambiguous) {
        showToast("Ambiguous anchor — quote matches multiple passages; apply manually or add context");
        return;
      }

      const normalizedReplacement = replacementText.replace(/\r\n?/g, "\n");
      inFlightReviewIdsRef.current.add(item.id);
      try {
        // Persist acceptance FIRST so a failed PATCH never mutates the editor or risks undoing user typing
        const res = await api.updateReviewItem(cur.path, liveItem.id, {
          status: "accepted",
          appliedReplacement: normalizedReplacement,
        });

        // Re-verify document, merge state & anchor after the async PATCH
        if (activeDocRef.current?.path !== cur.path) {
          void api
            .updateReviewItem(cur.path, liveItem.id, { status: "open" })
            .then(() => {
              void refreshReviewSummaries();
              showToast("Cancelled applying suggestion because you switched files");
            })
            .catch((reopenErr) => {
              showToast(
                `Switched files before applying suggestion, and reopening it failed: ${
                  reopenErr instanceof Error ? reopenErr.message : String(reopenErr)
                }`
              );
            });
          return;
        }
        const postPatchDocText =
          editorRef.current?.getDocText() ?? contentRef.current.replace(/\r\n?/g, "\n");
        const postPatchAnchor = resolveReviewAnchor(postPatchDocText, liveItem.anchor);
        if (activeConflictTotalRef.current > 0 || !postPatchAnchor || postPatchAnchor.ambiguous) {
          try {
            const reopened = await api.updateReviewItem(cur.path, liveItem.id, { status: "open" });
            setReviewsForPath(cur.path, reopened.items, reopened.parseError);
            void refreshReviewSummaries();
            showToast(
              activeConflictTotalRef.current > 0
                ? "Skipped applying suggestion because an inline merge became active"
                : "Skipped applying suggestion because the passage changed during save"
            );
          } catch (reopenErr) {
            showToast(
              `Skipped applying suggestion, but failed to reopen it: ${
                reopenErr instanceof Error ? reopenErr.message : String(reopenErr)
              }`
            );
          }
          return;
        }

        editorRef.current?.applyReviewSuggestion(
          postPatchAnchor.from,
          postPatchAnchor.to,
          normalizedReplacement,
          { id: liveItem.id, docPath: cur.path }
        );
        setReviewsForPath(cur.path, res.items, res.parseError);
        void refreshReviewSummaries();
        showToast("Accepted suggestion — save to write file (Ctrl+Z undoes & reopens)");
      } catch (err) {
        showToast(`Failed to accept suggestion: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        inFlightReviewIdsRef.current.delete(item.id);
      }
    },
    [refreshReviewSummaries, setReviewsForPath, showToast]
  );

  const handleUndoAcceptedSuggestion = useCallback(
    (id: string, docPath: string) => {
      void api
        .updateReviewItem(docPath, id, { status: "open" })
        .then((res) => {
          setReviewsForPath(docPath, res.items, res.parseError);
          void refreshReviewSummaries();
          showToast("Undid accepted suggestion and reopened it");
        })
        .catch((err) => {
          showToast(
            `Undid edit, but failed to reopen suggestion: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        });
    },
    [refreshReviewSummaries, setReviewsForPath, showToast]
  );

  const handleRedoAcceptedSuggestion = useCallback(
    (id: string, docPath: string, appliedReplacement: string) => {
      void api
        .updateReviewItem(docPath, id, { status: "accepted", appliedReplacement })
        .then((res) => {
          setReviewsForPath(docPath, res.items, res.parseError);
          void refreshReviewSummaries();
        })
        .catch((err) => {
          showToast(
            `Redid edit, but failed to mark suggestion accepted: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        });
    },
    [refreshReviewSummaries, setReviewsForPath, showToast]
  );

  const handleRejectReviewSuggestion = useCallback(
    async (item: ResolvedReviewItem) => {
      const cur = activeDocRef.current;
      if (!cur || inFlightReviewIdsRef.current.has(item.id)) return;
      inFlightReviewIdsRef.current.add(item.id);
      try {
        const res = await api.updateReviewItem(cur.path, item.id, { status: "rejected" });
        setReviewsForPath(cur.path, res.items, res.parseError);
        void refreshReviewSummaries();
      } catch (err) {
        showToast(`Failed to reject suggestion: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        inFlightReviewIdsRef.current.delete(item.id);
      }
    },
    [refreshReviewSummaries, setReviewsForPath, showToast]
  );

  const handleResolveReviewComment = useCallback(
    async (item: ResolvedReviewItem) => {
      const cur = activeDocRef.current;
      if (!cur || inFlightReviewIdsRef.current.has(item.id)) return;
      inFlightReviewIdsRef.current.add(item.id);
      try {
        const res = await api.updateReviewItem(cur.path, item.id, { status: "resolved" });
        setReviewsForPath(cur.path, res.items, res.parseError);
        void refreshReviewSummaries();
      } catch (err) {
        showToast(`Failed to resolve comment: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        inFlightReviewIdsRef.current.delete(item.id);
      }
    },
    [refreshReviewSummaries, setReviewsForPath, showToast]
  );

  const handleReopenReviewItem = useCallback(
    async (item: ResolvedReviewItem) => {
      const cur = activeDocRef.current;
      if (!cur || inFlightReviewIdsRef.current.has(item.id)) return;
      inFlightReviewIdsRef.current.add(item.id);
      try {
        const res = await api.updateReviewItem(cur.path, item.id, { status: "open" });
        setReviewsForPath(cur.path, res.items, res.parseError);
        void refreshReviewSummaries();
      } catch (err) {
        showToast(`Failed to reopen item: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        inFlightReviewIdsRef.current.delete(item.id);
      }
    },
    [refreshReviewSummaries, setReviewsForPath, showToast]
  );

  const handleDeleteReviewItem = useCallback(
    async (item: ResolvedReviewItem) => {
      const cur = activeDocRef.current;
      if (!cur || inFlightReviewIdsRef.current.has(item.id)) return;
      inFlightReviewIdsRef.current.add(item.id);
      try {
        const res = await api.deleteReviewItem(cur.path, item.id);
        setReviewsForPath(cur.path, res.items, res.parseError);
        if (selectedReviewId === item.id) setSelectedReviewId(null);
        void refreshReviewSummaries();
      } catch (err) {
        showToast(`Failed to delete item: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        inFlightReviewIdsRef.current.delete(item.id);
      }
    },
    [refreshReviewSummaries, selectedReviewId, setReviewsForPath, showToast]
  );

  const handleReplyReviewItem = useCallback(
    async (item: ResolvedReviewItem, text: string): Promise<boolean> => {
      const cur = activeDocRef.current;
      if (!cur) return false;
      try {
        const res = await api.addReviewReply(cur.path, item.id, text, "Liam");
        setReviewsForPath(cur.path, res.items, res.parseError);
        return true;
      } catch (err) {
        showToast(`Failed to add reply: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    [setReviewsForPath, showToast]
  );

  const handleCreateReviewComment = useCallback(
    async (input: CreateReviewItemInput): Promise<boolean> => {
      const cur = activeDocRef.current;
      if (!cur) return false;
      try {
        const res = await api.addReviewItems(cur.path, [input]);
        setReviewsForPath(cur.path, res.items);
        if (res.created[0]) setSelectedReviewId(res.created[0].id);
        void refreshReviewSummaries();
        showToast("Added comment");
        return true;
      } catch (err) {
        showToast(`Failed to add comment: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    [refreshReviewSummaries, setReviewsForPath, showToast]
  );

  const handleClearResolvedReviews = useCallback(async () => {
    const cur = activeDocRef.current;
    if (!cur) return;
    try {
      const res = await api.clearResolvedReviews(cur.path);
      setReviewsForPath(cur.path, res.items, res.parseError);
      void refreshReviewSummaries();
      showToast("Cleared resolved review items");
    } catch (err) {
      showToast(`Failed to clear resolved items: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [refreshReviewSummaries, setReviewsForPath, showToast]);

  const handleNavigateFromPreview = useCallback(
    (blogPath: string) => {
      const normalized = blogPath.replace(/\/?$/, "/");
      const match = files.find((f) => f.previewUrl === normalized);
      if (match && match.path !== activeDoc?.path) {
        void openFile(match.path);
      }
    },
    [files, activeDoc?.path, openFile]
  );

  const handleCreatePage = async (payload: {
    slug: string;
    title: string;
    kind: "post" | "section";
    description?: string;
    draft?: boolean;
    createAssetDir?: boolean;
  }) => {
    const created = await api.createPage(payload);
    await refreshFiles();
    setActiveDoc(created);
    activeDocRef.current = created;
    setContent(created.content);
    setSavedContent(created.content);
    setExternalDiskDoc(null);
    setPreMergeContent(null);
    setMergeTargetDiskDoc(null);
    setActiveConflictTotal(0);
    setSelectedReviewId(null);
    setReviewState({ path: created.path, items: [] });
    setLiveCommentSpans({});
    showToast(`Created ${created.path}`);
  };

  const handlePasteImage = useCallback(
    async (file: File) => {
      if (!activeDoc) return null;
      const slug = activeDoc.slug || "misc";
      try {
        const res = await api.saveImageAsset(file, slug);
        showToast(`Saved ${res.localPath}`);
        void refreshMedia();
        return {
          localPath: res.localPath,
          typstPath: res.typstPath,
          typstSnippet: res.typstSnippet,
        };
      } catch (err) {
        showToast(`Image paste failed: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    [activeDoc, refreshMedia, showToast]
  );

  const handleUndoPastedImage = useCallback(
    async (localPath: string) => {
      try {
        const res = await api.deleteLocalImageAsset(localPath);
        if (res.deleted) {
          showToast(`Undid paste — removed ${localPath}`);
          void refreshMedia();
        }
      } catch (err) {
        showToast(`Failed to remove ${localPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [refreshMedia, showToast]
  );

  const handleRedoPastedImage = useCallback(
    async (file: File, localPath: string) => {
      try {
        await api.restoreImageAsset(file, localPath);
        showToast(`Restored ${localPath}`);
        void refreshMedia();
      } catch (err) {
        showToast(`Failed to restore ${localPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [refreshMedia, showToast]
  );

  const localOnlyCount = mediaInventory?.stats.localOnly ?? 0;
  const missingR2Count = mediaInventory?.stats.expectedMissingInR2 ?? 0;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <span className="brand-mark">B</span>
            <span>Betwix</span>
          </div>

          <span
            className={`status-pill ${
              twylaStatus.state === "ready"
                ? "ok"
                : twylaStatus.state === "error"
                  ? "err"
                  : "warn"
            }`}
            title={twylaStatus.errorText ?? twylaStatus.lastBuildText ?? "Twyla dev server"}
          >
            Twyla:{" "}
            {twylaStatus.state === "ready"
              ? twylaStatus.lastBuildText ?? "Ready"
              : twylaStatus.state === "error"
                ? "Compile error"
                : twylaStatus.state}
          </span>
        </div>

        <div className="topbar-right">
          <button className="btn btn-sm" onClick={() => setShowWorkflow(true)}>
            <GitBranch size={13} />
            Git / Publish
          </button>
          <button
            className="btn btn-sm"
            onClick={() => setShowSettings(true)}
            title="Configure blog root, Twyla, Wrangler, and R2 credentials"
          >
            <Settings size={13} />
            Settings
          </button>
        </div>
      </header>

      <div className="workspace">
        <Sidebar
          files={files}
          activePath={activeDoc?.path ?? null}
          dirtyPath={dirty ? activeDoc?.path ?? null : null}
          reviewSummaries={reviewSummaries}
          onSelect={(p) => {
            if (dirty && !confirm("You have unsaved changes. Switch files anyway?")) return;
            void openFile(p);
          }}
          onRefresh={() => {
            void refreshFiles();
            void refreshReviewSummaries();
          }}
          onCreatePage={handleCreatePage}
        />

        <div className={`panes ${draggingSplit ? "dragging-split" : ""}`} ref={panesRef}>
          <EditorPane
            ref={editorRef}
            doc={activeDoc}
            content={content}
            dirty={dirty}
            saving={saving}
            autoSave={autoSave}
            lints={lints}
            reviews={resolvedReviews}
            selectedReviewId={selectedReviewId}
            showReviewOverlays={showReviewOverlays && activeConflictTotal === 0}
            style={{ width: `${splitPercent}%` }}
            onChange={handleEditorChange}
            onSave={() => void handleSave()}
            onToggleAutoSave={() =>
              setAutoSave((v) => {
                const next = !v;
                try {
                  localStorage.setItem("betwix:autoSave", String(next));
                } catch {
                  // ignore
                }
                return next;
              })
            }
            onWrapLines={() => void handleWrapLines()}
            wrapping={wrapping}
            onApplyLintFix={handleApplyLintFix}
            onAddWord={handleAddWord}
            onIgnoreLint={handleIgnoreLint}
            onSelectReview={handleSelectReviewFromEditor}
            onAcceptReviewSuggestion={(item, replacement) =>
              void handleAcceptReviewSuggestion(item, replacement)
            }
            onRejectReviewSuggestion={(item) => void handleRejectReviewSuggestion(item)}
            onResolveReviewComment={(item) => void handleResolveReviewComment(item)}
            onUndoAcceptedSuggestion={handleUndoAcceptedSuggestion}
            onRedoAcceptedSuggestion={handleRedoAcceptedSuggestion}
            onPasteImage={handlePasteImage}
            onUndoPastedImage={handleUndoPastedImage}
            onRedoPastedImage={handleRedoPastedImage}
            hasExternalChange={externalDiskDoc !== null}
            mergingExternal={mergingExternal}
            canCancelMerge={preMergeContent !== null}
            onMergeExternal={() => void handleOpenMerge()}
            onReloadExternal={handleReloadExternal}
            onKeepMineExternal={handleKeepMineExternal}
            onCancelMerge={handleCancelMerge}
            onConflictCountChange={handleConflictCountChange}
          />

          <div
            className="pane-splitter"
            role="separator"
            aria-orientation="vertical"
            title="Drag to resize editor and preview (double-click to reset 50/50)"
            onMouseDown={startSplitDrag}
            onDoubleClick={() => setSplitPercent(50)}
          />

          <section className="right-pane">
            <div className="pane-toolbar">
              <div className="tabs">
                <button
                  className={`tab-btn ${rightTab === "preview" ? "active" : ""}`}
                  onClick={() => setRightTab("preview")}
                >
                  <Eye size={13} />
                  Preview
                </button>
                <button
                  className={`tab-btn ${rightTab === "proofread" ? "active" : ""}`}
                  onClick={() => setRightTab("proofread")}
                >
                  <SpellCheck size={13} />
                  Proofread
                  <span
                    className={`badge-count ${
                      lints.some((l) => l.severity === "error")
                        ? "err"
                        : lints.length > 0
                          ? "warn"
                          : ""
                    }`}
                  >
                    {lints.length}
                  </span>
                </button>
                <button
                  className={`tab-btn ${rightTab === "reviews" ? "active" : ""}`}
                  onClick={() => setRightTab("reviews")}
                >
                  <MessageSquareText size={13} />
                  Reviews
                  <span
                    className={`badge-count ${
                      openHighReviewCount > 0 ? "err" : openReviewCount > 0 ? "warn" : ""
                    }`}
                  >
                    {openReviewCount}
                  </span>
                </button>
                <button
                  className={`tab-btn ${rightTab === "media" ? "active" : ""}`}
                  onClick={() => setRightTab("media")}
                >
                  <Cloud size={13} />
                  R2 Media
                  <span
                    className={`badge-count ${
                      missingR2Count > 0 ? "err" : localOnlyCount > 0 ? "warn" : ""
                    }`}
                    title={`${localOnlyCount} local-only, ${missingR2Count} missing in R2`}
                  >
                    {localOnlyCount > 0 ? `${localOnlyCount} local` : mediaInventory?.stats.total ?? 0}
                  </span>
                </button>
              </div>
            </div>

            {rightTab === "preview" && (
              <PreviewPane
                previewUrl={activeDoc?.previewUrl ?? "/"}
                twylaStatus={twylaStatus}
                onNavigateFromPreview={handleNavigateFromPreview}
                onRestartTwyla={() => void api.restartTwyla().then(setTwylaStatus)}
              />
            )}

            {rightTab === "proofread" && (
              <ProofreadPanel
                lints={lints}
                loading={lintLoading}
                engines={lintEngines}
                durationMs={lintDurationMs}
                warning={lintWarning}
                onRecheck={() => activeDoc && void runGrammarCheck(content, activeDoc.path)}
                onJumpToLint={(lint) => editorRef.current?.scrollToRange(lint.from, lint.to)}
                onApplyFix={handleApplyLintFix}
                onAddWord={handleAddWord}
                onIgnoreLint={handleIgnoreLint}
              />
            )}

            {rightTab === "reviews" && (
              <ReviewsPanel
                key={activeDoc?.path ?? "__none__"}
                docPath={activeDoc?.path ?? null}
                items={resolvedReviews}
                parseError={activeReviewParseError}
                mergeActive={activeConflictTotal > 0}
                loading={reviewsLoading}
                selectedId={selectedReviewId}
                selectionNonce={reviewSelectionNonce}
                showOverlays={showReviewOverlays}
                onToggleOverlays={handleToggleReviewOverlays}
                onRefresh={() => {
                  if (activeDoc) void refreshDocReviews(activeDoc.path);
                  void refreshReviewSummaries();
                }}
                onSelect={handleSelectReviewCard}
                onAcceptSuggestion={handleAcceptReviewSuggestion}
                onRejectSuggestion={handleRejectReviewSuggestion}
                onResolveComment={handleResolveReviewComment}
                onReopenItem={handleReopenReviewItem}
                onDeleteItem={handleDeleteReviewItem}
                onReply={handleReplyReviewItem}
                onCreateComment={handleCreateReviewComment}
                onClearResolved={handleClearResolvedReviews}
                getEditorSelectionAnchor={() => editorRef.current?.getSelectionAnchor() ?? null}
              />
            )}

            {rightTab === "media" && (
              <MediaPanel
                inventory={mediaInventory}
                loading={mediaLoading}
                currentPostSlug={activeDoc?.slug ?? null}
                onRefresh={() => void refreshMedia()}
                onOpenSettings={() => setShowSettings(true)}
                onInsertSnippet={(snippet) => editorRef.current?.insertAtCursor(snippet)}
                onToast={showToast}
              />
            )}
          </section>
        </div>
      </div>

      {showSettings && config && (
        <SettingsModal
          config={config}
          onUpdated={(next) => {
            setConfig(next);
            showToast("Settings saved");
            void refreshFiles();
            void refreshMedia();
            void refreshReviewSummaries();
          }}
          onClose={() => setShowSettings(false)}
        />
      )}

      {showWorkflow && (
        <WorkflowModal onClose={() => setShowWorkflow(false)} onToast={showToast} />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};
