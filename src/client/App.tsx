import React, { useCallback, useEffect, useRef, useState } from "react";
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
  FileWatchEvent,
  GrammarLint,
  MediaInventory,
  PublicConfig,
  TwylaStatus,
} from "../shared/types";
import type { ChangeDesc } from "@codemirror/state";
import { api, SaveConflictError } from "./api";
import { EditorPane, type EditorHandle } from "./components/EditorPane";
import { MediaPanel } from "./components/MediaPanel";
import { PreviewPane } from "./components/PreviewPane";
import { ProofreadPanel } from "./components/ProofreadPanel";
import { ReviewsPanel } from "./components/ReviewsPanel";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { WorkflowModal } from "./components/WorkflowModal";
import { useReviews } from "./useReviews";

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
  const activeConflictTotalRef = useRef(activeConflictTotal);
  activeDocRef.current = activeDoc;
  contentRef.current = content;
  savedContentRef.current = savedContent;
  activeConflictTotalRef.current = activeConflictTotal;

  const dirty = activeDoc !== null && content !== savedContent;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  const openReviewsTab = useCallback(() => setRightTab("reviews"), []);

  const reviews = useReviews({
    activeDoc,
    activeDocRef,
    content,
    contentRef,
    editorRef,
    activeConflictTotalRef,
    showToast,
    openReviewsTab,
  });
  const { refreshSummaries: refreshReviewSummaries, refreshDoc: refreshDocReviews, resetForDoc: resetReviewsForDoc, mapCommentSpans, syncCommentAnchorsOnSave } = reviews;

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

  const handleEditorChange = useCallback(
    (nextText: string, changes?: ChangeDesc, isFullReplace?: boolean) => {
      setContent(nextText);
      mapCommentSpans(nextText, changes, isFullReplace);
    },
    [mapCommentSpans]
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
        resetReviewsForDoc(relPath, true);
      } catch (err) {
        showToast(`Failed to open ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [resetReviewsForDoc, showToast]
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
      syncCommentAnchorsOnSave(activeDoc.path, content);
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
  }, [activeDoc, content, savedContent, activeConflictTotal, externalDiskDoc, refreshFiles, syncCommentAnchorsOnSave, showToast]);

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
    resetReviewsForDoc(created.path, false);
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
          reviewSummaries={reviews.summaries}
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
            reviews={reviews.resolvedReviews}
            selectedReviewId={reviews.selectedId}
            showReviewOverlays={reviews.showOverlays && activeConflictTotal === 0}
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
            onSelectReview={reviews.selectFromEditor}
            onAcceptReviewSuggestion={(item, rep) => void reviews.acceptSuggestion(item, rep)}
            onRejectReviewSuggestion={(item) => void reviews.rejectSuggestion(item)}
            onResolveReviewComment={(item) => void reviews.resolveComment(item)}
            onUndoAcceptedSuggestion={reviews.onUndoAccepted}
            onRedoAcceptedSuggestion={reviews.onRedoAccepted}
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
                      reviews.openHighCount > 0 ? "err" : reviews.openCount > 0 ? "warn" : ""
                    }`}
                  >
                    {reviews.openCount}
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
                items={reviews.resolvedReviews}
                parseError={reviews.parseError}
                mergeActive={activeConflictTotal > 0}
                loading={reviews.loading}
                selectedId={reviews.selectedId}
                selectionNonce={reviews.selectionNonce}
                showOverlays={reviews.showOverlays}
                onToggleOverlays={reviews.toggleOverlays}
                onRefresh={() => {
                  if (activeDoc) void refreshDocReviews(activeDoc.path);
                  void refreshReviewSummaries();
                }}
                onSelect={reviews.selectCard}
                onAcceptSuggestion={reviews.acceptSuggestion}
                onRejectSuggestion={reviews.rejectSuggestion}
                onResolveComment={reviews.resolveComment}
                onReopenItem={reviews.reopenItem}
                onDeleteItem={reviews.deleteItem}
                onReply={reviews.replyItem}
                onCreateComment={reviews.createComment}
                onClearResolved={reviews.clearResolved}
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
