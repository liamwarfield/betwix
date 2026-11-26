import React, { useEffect, useState } from "react";
import { BookPlus, Check, EyeOff, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import type { GrammarLint } from "../../shared/types";
import { api } from "../api";

interface ProofreadPanelProps {
  lints: GrammarLint[];
  loading: boolean;
  engines: string[];
  durationMs: number;
  warning?: string;
  onRecheck: () => void;
  onJumpToLint: (lint: GrammarLint) => void;
  onApplyFix: (lint: GrammarLint, insertText: string) => void;
  onAddWord: (word: string) => Promise<void>;
  onIgnoreLint: (lint: GrammarLint) => Promise<void>;
}

export const ProofreadPanel: React.FC<ProofreadPanelProps> = ({
  lints,
  loading,
  engines,
  durationMs,
  warning,
  onRecheck,
  onJumpToLint,
  onApplyFix,
  onAddWord,
  onIgnoreLint,
}) => {
  const [filter, setFilter] = useState<"all" | "error" | "warning" | "info">("all");
  const [showDict, setShowDict] = useState(false);
  const [dictWords, setDictWords] = useState<string[]>([]);
  const [newWord, setNewWord] = useState("");

  useEffect(() => {
    if (showDict) {
      api.getDictionary().then((r) => setDictWords(r.words)).catch(() => {});
    }
  }, [showDict]);

  const counts = {
    error: lints.filter((l) => l.severity === "error").length,
    warning: lints.filter((l) => l.severity === "warning").length,
    info: lints.filter((l) => l.severity === "info").length,
  };

  const visible = filter === "all" ? lints : lints.filter((l) => l.severity === filter);

  const handleAddDictWord = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newWord.trim()) return;
    await onAddWord(newWord.trim());
    const r = await api.getDictionary();
    setDictWords(r.words);
    setNewWord("");
  };

  const handleRemoveDictWord = async (word: string) => {
    const r = await api.removeDictionaryWord(word);
    setDictWords(r.words);
    onRecheck();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div className="pane-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
          <button
            className={`btn btn-sm ${filter === "all" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setFilter("all")}
          >
            All ({lints.length})
          </button>
          <button
            className={`btn btn-sm ${filter === "error" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setFilter("error")}
          >
            Spelling ({counts.error})
          </button>
          <button
            className={`btn btn-sm ${filter === "warning" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setFilter("warning")}
          >
            Grammar ({counts.warning})
          </button>
          <button
            className={`btn btn-sm ${filter === "info" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setFilter("info")}
          >
            Style ({counts.info})
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            className={`btn btn-sm ${showDict ? "btn-primary" : ""}`}
            onClick={() => setShowDict((v) => !v)}
          >
            <BookPlus size={12} />
            Dictionary
          </button>
          <button className="btn btn-sm" onClick={onRecheck} disabled={loading}>
            <RefreshCw size={12} />
            {loading ? "Checking…" : "Check"}
          </button>
        </div>
      </div>

      <div className="panel-scroll">
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--muted)" }}>
          <span>
            Engine: {engines.length > 0 ? engines.join(" + ") : "Harper (Typst)"} ·{" "}
            {durationMs}ms · Individual approval per fix
          </span>
        </div>

        {warning && <div className="callout warn">{warning}</div>}

        {showDict && (
          <div className="lint-card" style={{ background: "var(--bg-1)" }}>
            <div className="lint-card-header">
              <strong>Personal Dictionary ({dictWords.length} words)</strong>
              <span style={{ fontSize: 11, color: "var(--muted)" }}>
                Saved to ~/.config/betwix/dictionary.json
              </span>
            </div>
            <form onSubmit={handleAddDictWord} style={{ display: "flex", gap: 6 }}>
              <input
                className="input"
                placeholder="Add custom term (e.g. unembedding, twyla)…"
                value={newWord}
                onChange={(e) => setNewWord(e.target.value)}
              />
              <button className="btn btn-primary btn-sm" type="submit">
                Add
              </button>
            </form>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 5, maxHeight: 130, overflowY: "auto" }}>
              {dictWords.map((w) => (
                <span
                  key={w}
                  className="status-pill"
                  style={{ gap: 4, padding: "2px 7px", fontSize: 11 }}
                >
                  {w}
                  <button
                    type="button"
                    style={{ background: "none", border: 0, padding: 0, color: "var(--muted)", display: "inline-flex" }}
                    onClick={() => handleRemoveDictWord(w)}
                    title={`Remove "${w}"`}
                  >
                    <Trash2 size={10} />
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}

        {visible.length === 0 && !loading && (
          <div className="callout ok" style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Sparkles size={15} />
            <span>
              {lints.length === 0
                ? "No spelling or grammar issues detected in this file."
                : "No issues in this category."}
            </span>
          </div>
        )}

        {visible.map((lint) => {
          const isSingleWord = /^[A-Za-z][A-Za-z0-9'-]*$/.test(lint.problemText);
          return (
            <div
              key={lint.id}
              className="lint-card"
              onClick={() => onJumpToLint(lint)}
              style={{ cursor: "pointer" }}
            >
              <div className="lint-card-header">
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span
                    className={`status-pill ${
                      lint.severity === "error"
                        ? "err"
                        : lint.severity === "warning"
                          ? "warn"
                          : "info"
                    }`}
                  >
                    {lint.kindPretty}
                  </span>
                  <span style={{ fontSize: 11, color: "var(--muted)", fontFamily: "var(--font-mono)" }}>
                    L{lint.line}:{lint.col}
                  </span>
                </div>
                <span style={{ fontSize: 10.5, color: "var(--muted)" }}>{lint.source}</span>
              </div>

              <div className="lint-context">
                {lint.contextBefore && <span>…{lint.contextBefore}</span>}
                <span className={`lint-problem ${lint.severity}`}>{lint.problemText}</span>
                {lint.contextAfter && <span>{lint.contextAfter}…</span>}
              </div>

              <div style={{ fontSize: 12, color: "var(--ink-2)" }}>{lint.message}</div>

              <div className="lint-actions" onClick={(e) => e.stopPropagation()}>
                {lint.suggestions.slice(0, 4).map((sug, idx) => {
                  const insert =
                    sug.kind === "remove"
                      ? ""
                      : sug.kind === "insert_after"
                        ? lint.problemText + sug.text
                        : sug.text;
                  const label =
                    sug.kind === "remove"
                      ? "Remove"
                      : sug.kind === "insert_after"
                        ? `Insert "${sug.text}"`
                        : `"${sug.text}"`;
                  return (
                    <button
                      key={idx}
                      className="btn btn-sm btn-primary"
                      onClick={() => onApplyFix(lint, insert)}
                    >
                      <Check size={12} />
                      {label}
                    </button>
                  );
                })}

                {lint.severity === "error" && isSingleWord && (
                  <button
                    className="btn btn-sm"
                    onClick={() => onAddWord(lint.problemText)}
                    title={`Add "${lint.problemText}" to personal dictionary`}
                  >
                    <BookPlus size={12} />
                    Add word
                  </button>
                )}

                <button
                  className="btn btn-sm btn-ghost"
                  onClick={() => onIgnoreLint(lint)}
                  title="Dismiss and ignore this suggestion"
                >
                  <EyeOff size={12} />
                  Dismiss
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
