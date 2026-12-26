import React, { useEffect, useImperativeHandle, useRef } from "react";
import { EditorState, StateEffect, StateField, type ChangeDesc } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  invertedEffects,
  isolateHistory,
} from "@codemirror/commands";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  GitMerge,
  RefreshCw,
  Save,
  Undo2,
  WrapText,
} from "lucide-react";
import type { BlogDocument, GrammarLint, ResolvedReviewItem, ReviewAnchor } from "../../shared/types";
import { setTypstDraftFlag } from "../../shared/typstMeta";
import { betwixHighlightStyle, typstLanguage } from "../typstLanguage";
import {
  mergeConflictDecorations,
  parseConflictBlocks,
  resolveAllConflictBlocks,
} from "../mergeDecorations";
import {
  createReviewOverlayExtension,
  setReviewOverlayEffect,
  type ReviewOverlayCallbacks,
} from "../reviewDecorations";

export interface EditorHandle {
  scrollToRange: (from: number, to: number, focus?: boolean) => void;
  applyReplacement: (from: number, to: number, insert: string, isolateUndo?: boolean) => void;
  applyReviewSuggestion: (
    from: number,
    to: number,
    insert: string,
    meta: { id: string; docPath: string }
  ) => void;
  getDocText: () => string;
  insertAtCursor: (text: string) => void;
  replaceAllContent: (nextContent: string) => void;
  scrollToConflict: (dir: "first" | "next" | "prev") => void;
  resolveAllConflicts: (mode: "incoming" | "current" | "clean_incoming") => void;
  getSelectionAnchor: () => ReviewAnchor | null;
}

interface EditorPaneProps {
  doc: BlogDocument | null;
  content: string;
  dirty: boolean;
  saving: boolean;
  autoSave: boolean;
  lints: GrammarLint[];
  reviews: ResolvedReviewItem[];
  selectedReviewId: string | null;
  showReviewOverlays: boolean;
  style?: React.CSSProperties;
  onChange: (next: string, changes?: ChangeDesc, isFullReplace?: boolean) => void;
  onSave: () => void;
  onToggleAutoSave: () => void;
  onWrapLines: () => void;
  wrapping: boolean;
  onApplyLintFix: (lint: GrammarLint, replacementText: string) => void;
  onAddWord: (word: string) => Promise<void>;
  onIgnoreLint: (lint: GrammarLint) => Promise<void>;
  onSelectReview: (id: string, openPanel?: boolean) => void;
  onAcceptReviewSuggestion: (item: ResolvedReviewItem, replacementText: string) => void;
  onRejectReviewSuggestion: (item: ResolvedReviewItem) => void;
  onResolveReviewComment: (item: ResolvedReviewItem) => void;
  onUndoAcceptedSuggestion: (id: string, docPath: string) => void;
  onRedoAcceptedSuggestion: (id: string, docPath: string, appliedReplacement: string) => void;
  onPasteImage: (
    file: File
  ) => Promise<{ localPath: string; typstPath: string; typstSnippet: string } | null>;
  onUndoPastedImage: (localPath: string) => Promise<void>;
  onRedoPastedImage: (file: File, localPath: string) => Promise<void>;
  hasExternalChange: boolean;
  mergingExternal: boolean;
  canCancelMerge: boolean;
  onMergeExternal: () => void;
  onReloadExternal: () => void;
  onKeepMineExternal: () => void;
  onCancelMerge: () => void;
  onConflictCountChange: (counts: { total: number; conflicts: number; incoming: number }) => void;
}

const SNIPPETS: Array<{ label: string; insert: string }> = [
  { label: "#link", insert: '#link("https://")[text]' },
  { label: "#footnote", insert: "#footnote[note]" },
  { label: "#image", insert: '#image("/assets/SLUG/file.png", alt: "")' },
  {
    label: "#image-compare",
    insert:
      '#image-compare(\n  "/assets/SLUG/left.png",\n  "/assets/SLUG/right.png",\n  left-label: "Before",\n  right-label: "After",\n  caption: "",\n)',
  },
  {
    label: "#carousel",
    insert: '#carousel(\n  image("/assets/SLUG/slide-1.png", alt: ""),\n  image("/assets/SLUG/slide-2.png", alt: ""),\n)',
  },
  { label: "blockquote", insert: "#html.blockquote[\n  \n]" },
];

const setPathEffect = StateEffect.define<string>();
const acceptedSuggestionEffect = StateEffect.define<{
  id: string;
  docPath: string;
  appliedReplacement: string;
  phase: "apply" | "undo" | "redo";
}>();
const pathField = StateField.define<string>({
  create: () => "",
  update(val, tr) {
    for (const e of tr.effects) if (e.is(setPathEffect)) return e.value;
    return val;
  },
});

export const EditorPane = React.forwardRef<EditorHandle, EditorPaneProps>(
  (
    {
      doc,
      content,
      dirty,
      saving,
      autoSave,
      lints,
      reviews,
      selectedReviewId,
      showReviewOverlays,
      style,
      onChange,
      onSave,
      onToggleAutoSave,
      onWrapLines,
      wrapping,
      onApplyLintFix,
      onAddWord,
      onIgnoreLint,
      onSelectReview,
      onAcceptReviewSuggestion,
      onRejectReviewSuggestion,
      onResolveReviewComment,
      onUndoAcceptedSuggestion,
      onRedoAcceptedSuggestion,
      onPasteImage,
      onUndoPastedImage,
      onRedoPastedImage,
      hasExternalChange,
      mergingExternal,
      canCancelMerge,
      onMergeExternal,
      onReloadExternal,
      onKeepMineExternal,
      onCancelMerge,
      onConflictCountChange,
    },
    ref
  ) => {
    const [conflictCounts, setConflictCounts] = React.useState({
      total: 0,
      conflicts: 0,
      incoming: 0,
    });
    const hostRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const onChangeRef = useRef(onChange);
    const onSaveRef = useRef(onSave);
    const onApplyLintRef = useRef(onApplyLintFix);
    const onAddWordRef = useRef(onAddWord);
    const onIgnoreLintRef = useRef(onIgnoreLint);
    const onPasteImageRef = useRef(onPasteImage);
    const onUndoPastedImageRef = useRef(onUndoPastedImage);
    const onRedoPastedImageRef = useRef(onRedoPastedImage);
    const onConflictCountChangeRef = useRef(onConflictCountChange);
    const reviewCallbacksRef = useRef<ReviewOverlayCallbacks>({
      onSelect: onSelectReview,
      onAccept: onAcceptReviewSuggestion,
      onReject: onRejectReviewSuggestion,
      onResolve: onResolveReviewComment,
    });
    const onUndoAcceptedSuggestionRef = useRef(onUndoAcceptedSuggestion);
    const onRedoAcceptedSuggestionRef = useRef(onRedoAcceptedSuggestion);
    const pastedImagesRef = useRef<
      Map<string, { localPath: string; typstPath: string; file: File; deleted: boolean }>
    >(new Map());
    const suppressChangeRef = useRef(false);

    onChangeRef.current = onChange;
    onSaveRef.current = onSave;
    onApplyLintRef.current = onApplyLintFix;
    onAddWordRef.current = onAddWord;
    onIgnoreLintRef.current = onIgnoreLint;
    onPasteImageRef.current = onPasteImage;
    onUndoPastedImageRef.current = onUndoPastedImage;
    onRedoPastedImageRef.current = onRedoPastedImage;
    onConflictCountChangeRef.current = onConflictCountChange;
    onUndoAcceptedSuggestionRef.current = onUndoAcceptedSuggestion;
    onRedoAcceptedSuggestionRef.current = onRedoAcceptedSuggestion;
    reviewCallbacksRef.current = {
      onSelect: onSelectReview,
      onAccept: onAcceptReviewSuggestion,
      onReject: onRejectReviewSuggestion,
      onResolve: onResolveReviewComment,
    };

    // Mount CodeMirror once
    useEffect(() => {
      if (!hostRef.current) return;
      const saveKeymap = keymap.of([
        {
          key: "Mod-s",
          preventDefault: true,
          run: () => {
            onSaveRef.current();
            return true;
          },
        },
      ]);

      const insertImageSnippets = async (
        view: EditorView,
        files: File[],
        insertPos?: number
      ) => {
        const snippets: string[] = [];
        for (const f of files) {
          const saved = await onPasteImageRef.current(f);
          if (saved) {
            snippets.push(saved.typstSnippet);
            pastedImagesRef.current.set(saved.typstPath, {
              localPath: saved.localPath,
              typstPath: saved.typstPath,
              file: f,
              deleted: false,
            });
          }
        }
        if (snippets.length === 0) return;

        const block = snippets.join("\n");
        const sel = view.state.selection.main;
        const from = insertPos ?? sel.from;
        const to = insertPos ?? sel.to;

        // Place cursor right inside `alt: "|"` of the last inserted #image(...)
        const altMarker = 'alt: ""';
        const altIdx = block.lastIndexOf(altMarker);
        const cursorPos = altIdx !== -1 ? from + altIdx + altMarker.length - 1 : from + block.length;

        view.dispatch({
          changes: { from, to, insert: block },
          selection: { anchor: cursorPos },
          effects: EditorView.scrollIntoView(cursorPos, { y: "center" }),
          annotations: isolateHistory.of("full"),
        });
        view.focus();
      };

      const imageEventHandlers = EditorView.domEventHandlers({
        paste(event, view) {
          const dt = event.clipboardData;
          if (!dt) return false;
          const images: File[] = [];
          for (const item of Array.from(dt.items)) {
            if (item.kind === "file" && item.type.startsWith("image/")) {
              const f = item.getAsFile();
              if (f) images.push(f);
            }
          }
          if (images.length === 0) return false;
          event.preventDefault();
          void insertImageSnippets(view, images);
          return true;
        },
        drop(event, view) {
          const dt = event.dataTransfer;
          if (!dt || !dt.files || dt.files.length === 0) return false;
          const images = Array.from(dt.files).filter((f) => f.type.startsWith("image/"));
          if (images.length === 0) return false;
          event.preventDefault();
          const dropPos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? undefined;
          void insertImageSnippets(view, images, dropPos);
          return true;
        },
      });

      const state = EditorState.create({
        doc: content,
        extensions: [
          pathField,
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          drawSelection(),
          history(),
          invertedEffects.of((tr) => {
            const out: StateEffect<unknown>[] = [];
            for (const e of tr.effects) {
              if (e.is(acceptedSuggestionEffect)) {
                const nextPhase = e.value.phase === "undo" ? "redo" : "undo";
                out.push(
                  acceptedSuggestionEffect.of({
                    ...e.value,
                    phase: nextPhase,
                  })
                );
              }
            }
            return out;
          }),
          search({ top: true }),
          highlightSelectionMatches(),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ class: "cm-80col-guide" }),
          typstLanguage,
          betwixHighlightStyle,
          mergeConflictDecorations,
          createReviewOverlayExtension(reviewCallbacksRef),
          imageEventHandlers,
          saveKeymap,
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const blocks = parseConflictBlocks(update.state.doc);
              const conflicts = blocks.filter((b) => b.isConflict).length;
              const incoming = blocks.length - conflicts;
              const nextCounts = { total: blocks.length, conflicts, incoming };
              setConflictCounts((prev) =>
                prev.total === nextCounts.total &&
                prev.conflicts === nextCounts.conflicts &&
                prev.incoming === nextCounts.incoming
                  ? prev
                  : nextCounts
              );
              onConflictCountChangeRef.current(nextCounts);
            }
            if (update.docChanged && !suppressChangeRef.current) {
              const nextText = update.state.doc.toString();
              const startLen = update.startState.doc.length;
              let isFullReplace = false;
              if (startLen > 0) {
                update.changes.iterChangedRanges((fromA, toA) => {
                  if (fromA === 0 && toA === startLen) isFullReplace = true;
                });
              }
              onChangeRef.current(nextText, update.changes, isFullReplace);

              for (const tr of update.transactions) {
                for (const e of tr.effects) {
                  if (e.is(acceptedSuggestionEffect)) {
                    if (e.value.phase === "undo") {
                      onUndoAcceptedSuggestionRef.current(e.value.id, e.value.docPath);
                    } else if (e.value.phase === "redo") {
                      onRedoAcceptedSuggestionRef.current(
                        e.value.id,
                        e.value.docPath,
                        e.value.appliedReplacement
                      );
                    }
                  }
                }
              }

              if (pastedImagesRef.current.size > 0) {
                const isUndo = update.transactions.some((tr) => tr.isUserEvent("undo"));
                const isRedo = update.transactions.some((tr) => tr.isUserEvent("redo"));
                if (isUndo || isRedo) {
                  const prevText = update.startState.doc.toString();
                  for (const entry of pastedImagesRef.current.values()) {
                    const wasPresent = prevText.includes(entry.typstPath);
                    const isPresent = nextText.includes(entry.typstPath);
                    if (isUndo && wasPresent && !isPresent && !entry.deleted) {
                      entry.deleted = true;
                      void onUndoPastedImageRef.current(entry.localPath);
                    } else if (isRedo && !wasPresent && isPresent && entry.deleted) {
                      entry.deleted = false;
                      void onRedoPastedImageRef.current(entry.file, entry.localPath);
                    }
                  }
                }
              }
            }
          }),
        ],
      });

      const view = new EditorView({
        state,
        parent: hostRef.current,
      });
      viewRef.current = view;

      return () => {
        view.destroy();
        viewRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Reset document when switching files
    useEffect(() => {
      const view = viewRef.current;
      if (!view || !doc) return;
      const currentPath = view.state.field(pathField);
      if (currentPath !== doc.path) {
        pastedImagesRef.current.clear();
        suppressChangeRef.current = true;
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: content },
          selection: { anchor: 0 },
          effects: setPathEffect.of(doc.path),
        });
        view.dispatch(setDiagnostics(view.state, []));
        suppressChangeRef.current = false;
      }
    }, [doc?.path]);

    // Push grammar diagnostics into CodeMirror
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const docLen = view.state.doc.length;
      const diags: Diagnostic[] = [];

      for (const lint of lints) {
        const from = Math.max(0, Math.min(lint.from, docLen));
        const to = Math.max(from, Math.min(lint.to, docLen));
        if (from === to && lint.suggestions.length === 0) continue;

        const actions: Array<NonNullable<Diagnostic["actions"]>[number]> = lint.suggestions
          .slice(0, 3)
          .map((sug) => {
            const label =
              sug.kind === "remove"
                ? "Remove"
                : sug.kind === "insert_after"
                  ? `Insert "${sug.text}"`
                  : `→ "${sug.text}"`;
            return {
              name: label,
              apply(v) {
                const insert =
                  sug.kind === "remove"
                    ? ""
                    : sug.kind === "insert_after"
                      ? v.state.sliceDoc(from, to) + sug.text
                      : sug.text;
                onApplyLintRef.current(lint, insert);
              },
            };
          });

        const isSingleWord = /^[A-Za-z][A-Za-z0-9'-]*$/.test(lint.problemText);
        if ((lint.severity === "error" || lint.kind === "Spelling") && isSingleWord) {
          actions.push({
            name: `+ Add "${lint.problemText}" to dictionary`,
            apply() {
              void onAddWordRef.current(lint.problemText);
            },
          });
        }

        actions.push({
          name: "Dismiss",
          apply() {
            void onIgnoreLintRef.current(lint);
          },
        });

        diags.push({
          from,
          to,
          severity: lint.severity,
          message: `[${lint.kindPretty}] ${lint.message}`,
          actions,
        });
      }

      view.dispatch(setDiagnostics(view.state, diags));
    }, [lints]);

    // Push resolved review comments & suggestions into CodeMirror decorations
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: setReviewOverlayEffect.of({
          items: reviews,
          selectedId: selectedReviewId,
          visible: showReviewOverlays,
        }),
      });
    }, [reviews, selectedReviewId, showReviewOverlays]);

    useImperativeHandle(ref, () => ({
      scrollToRange(from: number, to: number, focus = true) {
        const view = viewRef.current;
        if (!view) return;
        const max = view.state.doc.length;
        const a = Math.max(0, Math.min(from, max));
        const b = Math.max(a, Math.min(to, max));
        view.dispatch({
          selection: { anchor: a, head: b },
          effects: EditorView.scrollIntoView(a, { y: "center" }),
        });
        if (focus) view.focus();
      },
      applyReplacement(from: number, to: number, insert: string, isolateUndo = false) {
        const view = viewRef.current;
        if (!view) return;
        const max = view.state.doc.length;
        const a = Math.max(0, Math.min(from, max));
        const b = Math.max(a, Math.min(to, max));
        view.dispatch({
          changes: { from: a, to: b, insert },
          selection: { anchor: a + insert.length },
          effects: EditorView.scrollIntoView(a, { y: "center" }),
          ...(isolateUndo ? { annotations: isolateHistory.of("full") } : {}),
        });
        view.focus();
      },
      applyReviewSuggestion(
        from: number,
        to: number,
        insert: string,
        meta: { id: string; docPath: string }
      ) {
        const view = viewRef.current;
        if (!view) return;
        const normalizedInsert = insert.replace(/\r\n?/g, "\n");
        const max = view.state.doc.length;
        const a = Math.max(0, Math.min(from, max));
        const b = Math.max(a, Math.min(to, max));
        const anchor = a + normalizedInsert.length;
        view.dispatch({
          changes: { from: a, to: b, insert: normalizedInsert },
          selection: { anchor },
          effects: [
            EditorView.scrollIntoView(a, { y: "center" }),
            acceptedSuggestionEffect.of({
              id: meta.id,
              docPath: meta.docPath,
              appliedReplacement: normalizedInsert,
              phase: "apply",
            }),
          ],
          annotations: isolateHistory.of("full"),
        });
        view.focus();
      },
      getDocText(): string {
        return viewRef.current?.state.doc.toString() ?? "";
      },
      insertAtCursor(text: string) {
        const view = viewRef.current;
        if (!view) return;
        const sel = view.state.selection.main;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: text },
          selection: { anchor: sel.from + text.length },
          effects: EditorView.scrollIntoView(sel.from, { y: "center" }),
        });
        view.focus();
      },
      replaceAllContent(nextContent: string) {
        const view = viewRef.current;
        if (!view) return;
        const current = view.state.doc.toString();
        if (current === nextContent) return;
        const scrollTop = view.scrollDOM.scrollTop;
        const selAnchor = Math.min(view.state.selection.main.anchor, nextContent.length);
        view.dispatch({
          changes: { from: 0, to: current.length, insert: nextContent },
          selection: { anchor: selAnchor },
          annotations: isolateHistory.of("full"),
        });
        requestAnimationFrame(() => {
          view.scrollDOM.scrollTop = scrollTop;
        });
      },
      scrollToConflict(dir: "first" | "next" | "prev") {
        const view = viewRef.current;
        if (!view) return;
        const blocks = parseConflictBlocks(view.state.doc);
        if (blocks.length === 0) return;
        const curPos = view.state.selection.main.head;
        let target = blocks[0];
        if (dir === "next") {
          target = blocks.find((b) => b.from > curPos) ?? blocks[0];
        } else if (dir === "prev") {
          const earlier = blocks.filter((b) => b.from < curPos);
          target = earlier.length > 0 ? earlier[earlier.length - 1] : blocks[blocks.length - 1];
        }
        view.dispatch({
          selection: { anchor: target.from },
          effects: EditorView.scrollIntoView(target.from, { y: "center" }),
        });
        view.focus();
      },
      resolveAllConflicts(mode: "incoming" | "current" | "clean_incoming") {
        const view = viewRef.current;
        if (!view) return;
        resolveAllConflictBlocks(view, mode);
      },
      getSelectionAnchor(): ReviewAnchor | null {
        const view = viewRef.current;
        if (!view) return null;
        const sel = view.state.selection.main;
        if (sel.from === sel.to) return null;
        const docState = view.state.doc;
        const quote = docState.sliceString(sel.from, sel.to);
        if (!quote.trim()) return null;
        const before = docState.sliceString(Math.max(0, sel.from - 24), sel.from);
        const after = docState.sliceString(sel.to, Math.min(docState.length, sel.to + 24));
        const lineHint = docState.lineAt(sel.from).number;
        return {
          quote,
          ...(before ? { before } : {}),
          ...(after ? { after } : {}),
          lineHint,
        };
      },
    }));

    const isTypstContent = Boolean(doc?.path.startsWith("content/") && doc.path.endsWith(".typ"));

    const handleToggleDraft = () => {
      if (!doc || !viewRef.current) return;
      const next = setTypstDraftFlag(viewRef.current.state.doc.toString(), !doc.meta.draft);
      viewRef.current.dispatch({
        changes: { from: 0, to: viewRef.current.state.doc.length, insert: next },
      });
    };

    const insertSnippet = (raw: string) => {
      const slug = doc?.slug && doc.slug !== "home" ? doc.slug : "post-slug";
      const expanded = raw.replaceAll("SLUG", slug);
      const view = viewRef.current;
      if (!view) return;
      const sel = view.state.selection.main;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: expanded },
        selection: { anchor: sel.from + expanded.length },
      });
      view.focus();
    };

    return (
      <section className="editor-pane" style={style}>
        <div className="pane-toolbar">
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: 12,
                color: "var(--ink)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={doc?.path}
            >
              {doc?.path ?? "No file selected"}
            </span>
            {dirty && <span className="status-pill warn">Unsaved</span>}
            {isTypstContent && doc && (
              <button
                className={`btn btn-sm ${doc.meta.draft ? "btn-danger" : ""}`}
                onClick={handleToggleDraft}
                title="Toggle draft: true/false in #set document(...)"
              >
                {doc.meta.draft ? <EyeOff size={12} /> : <Eye size={12} />}
                {doc.meta.draft ? "Draft" : "Published"}
              </button>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {isTypstContent && (
              <button
                className="btn btn-sm"
                onClick={onWrapLines}
                disabled={wrapping}
                title="Wrap prose lines to 80 columns using wrap-lines.py (undoable)"
              >
                <WrapText size={13} />
                {wrapping ? "Wrapping…" : "Wrap 80"}
              </button>
            )}
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontSize: 11.5,
                color: "var(--ink-2)",
                cursor: "pointer",
                padding: "0 4px",
              }}
              title="Automatically save 500ms after typing so Twyla live-reloads"
            >
              <input type="checkbox" checked={autoSave} onChange={onToggleAutoSave} />
              <span>Auto-save</span>
            </label>
            <button
              className={`btn btn-sm ${dirty ? "btn-primary" : ""}`}
              onClick={onSave}
              disabled={!doc || saving || !dirty}
              title="Save (Ctrl/Cmd+S)"
            >
              <Save size={13} />
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>

        {isTypstContent && (
          <div className="snippet-bar">
            <span style={{ fontSize: 10.5, color: "var(--muted)", marginRight: 4 }}>Insert:</span>
            {SNIPPETS.map((s) => (
              <button
                key={s.label}
                className="snippet-chip"
                onClick={() => insertSnippet(s.insert)}
              >
                {s.label}
              </button>
            ))}
          </div>
        )}

        {hasExternalChange && (
          <div className="external-change-banner">
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <AlertTriangle size={15} style={{ flexShrink: 0 }} />
              <span>
                <strong>Changed on disk</strong> — another tool or agent modified this file while
                you have unsaved edits.
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              <button
                className="btn btn-sm btn-primary"
                onClick={onMergeExternal}
                disabled={mergingExternal}
              >
                <GitMerge size={12} />
                {mergingExternal ? "Merging…" : "Merge Changes"}
              </button>
              <button className="btn btn-sm" onClick={onReloadExternal}>
                <RefreshCw size={12} />
                Reload Disk
              </button>
              <button
                className="btn btn-sm btn-ghost"
                onClick={onKeepMineExternal}
                title="Keep your editor buffer and overwrite disk when you click Save"
              >
                Keep Mine
              </button>
            </div>
          </div>
        )}

        {conflictCounts.total > 0 && (
          <div className="merge-toolbar">
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <GitMerge size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
              <span style={{ fontWeight: 600 }}>
                {conflictCounts.conflicts > 0 && (
                  <span style={{ color: "var(--amber)" }}>
                    {conflictCounts.conflicts} conflict{conflictCounts.conflicts === 1 ? "" : "s"}
                  </span>
                )}
                {conflictCounts.conflicts > 0 && conflictCounts.incoming > 0 && " · "}
                {conflictCounts.incoming > 0 && (
                  <span style={{ color: "#60a5fa" }}>
                    {conflictCounts.incoming} incoming change
                    {conflictCounts.incoming === 1 ? "" : "s"}
                  </span>
                )}
              </span>
              <div style={{ display: "flex", gap: 2 }}>
                <button
                  className="btn btn-sm btn-icon btn-ghost"
                  title="Previous change"
                  onClick={() => {
                    const view = viewRef.current;
                    if (!view) return;
                    const blocks = parseConflictBlocks(view.state.doc);
                    if (blocks.length === 0) return;
                    const cur = view.state.selection.main.head;
                    const earlier = blocks.filter((b) => b.from < cur);
                    const target = earlier.length > 0 ? earlier[earlier.length - 1] : blocks[blocks.length - 1];
                    view.dispatch({
                      selection: { anchor: target.from },
                      effects: EditorView.scrollIntoView(target.from, { y: "center" }),
                    });
                    view.focus();
                  }}
                >
                  <ChevronUp size={14} />
                </button>
                <button
                  className="btn btn-sm btn-icon btn-ghost"
                  title="Next change"
                  onClick={() => {
                    const view = viewRef.current;
                    if (!view) return;
                    const blocks = parseConflictBlocks(view.state.doc);
                    if (blocks.length === 0) return;
                    const cur = view.state.selection.main.head;
                    const target = blocks.find((b) => b.from > cur) ?? blocks[0];
                    view.dispatch({
                      selection: { anchor: target.from },
                      effects: EditorView.scrollIntoView(target.from, { y: "center" }),
                    });
                    view.focus();
                  }}
                >
                  <ChevronDown size={14} />
                </button>
              </div>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {conflictCounts.incoming > 0 && conflictCounts.conflicts > 0 && (
                <button
                  className="btn btn-sm"
                  onClick={() => viewRef.current && resolveAllConflictBlocks(viewRef.current, "clean_incoming")}
                  title="Auto-accept all non-conflicting incoming disk changes"
                >
                  Accept Clean ({conflictCounts.incoming})
                </button>
              )}
              <button
                className="btn btn-sm btn-merge-incoming"
                onClick={() => viewRef.current && resolveAllConflictBlocks(viewRef.current, "incoming")}
              >
                Accept All Incoming
              </button>
              <button
                className="btn btn-sm btn-merge-current"
                onClick={() => viewRef.current && resolveAllConflictBlocks(viewRef.current, "current")}
              >
                Accept All Current
              </button>
              {canCancelMerge && (
                <button
                  className="btn btn-sm btn-ghost"
                  onClick={onCancelMerge}
                  title="Discard merge view and return to your pre-merge edits"
                >
                  <Undo2 size={12} />
                  Cancel
                </button>
              )}
            </div>
          </div>
        )}

        <div className="editor-host" ref={hostRef} />
      </section>
    );
  }
);
