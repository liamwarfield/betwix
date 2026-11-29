import React, { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, GitMerge, X } from "lucide-react";
import type { MergeHunk, ThreeWayMergeResult } from "../../shared/types";

type ConflictChoice = "ours" | "theirs" | "both_ours_first" | "both_theirs_first";

interface MergeModalProps {
  filePath: string;
  mergeResult: ThreeWayMergeResult;
  onApply: (resolvedContent: string) => void;
  onInsertMarkers: (rawMergedWithMarkers: string) => void;
  onClose: () => void;
}

function resolveHunkText(hunk: Extract<MergeHunk, { kind: "conflict" }>, choice: ConflictChoice): string {
  switch (choice) {
    case "ours":
      return hunk.ours;
    case "theirs":
      return hunk.theirs;
    case "both_ours_first":
      return [hunk.ours, hunk.theirs].filter((s) => s.length > 0).join("\n");
    case "both_theirs_first":
      return [hunk.theirs, hunk.ours].filter((s) => s.length > 0).join("\n");
  }
}

export const MergeModal: React.FC<MergeModalProps> = ({
  filePath,
  mergeResult,
  onApply,
  onInsertMarkers,
  onClose,
}) => {
  const conflicts = useMemo(
    () =>
      mergeResult.hunks.filter(
        (h): h is Extract<MergeHunk, { kind: "conflict" }> => h.kind === "conflict"
      ),
    [mergeResult.hunks]
  );

  // Default each conflict to "theirs" (disk/agent) or let user pick per hunk
  const [choices, setChoices] = useState<Record<number, ConflictChoice>>(() => {
    const init: Record<number, ConflictChoice> = {};
    for (const c of conflicts) init[c.id] = "theirs";
    return init;
  });

  const setAll = (choice: ConflictChoice) => {
    const next: Record<number, ConflictChoice> = {};
    for (const c of conflicts) next[c.id] = choice;
    setChoices(next);
  };

  const resolvedContent = useMemo(() => {
    if (!mergeResult.hasConflicts) return mergeResult.mergedContent;
    const parts: string[] = [];
    for (const h of mergeResult.hunks) {
      if (h.kind === "common") {
        parts.push(h.text);
      } else {
        const text = resolveHunkText(h, choices[h.id] ?? "theirs");
        if (text.length > 0) parts.push(text);
      }
    }
    return parts.join("\n");
  }, [mergeResult, choices]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ width: 820 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <GitMerge size={16} />
            <h3>Merge External Changes — {filePath}</h3>
          </div>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          {!mergeResult.hasConflicts ? (
            <div className="callout ok" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
              <span>
                <strong>Clean 3-way merge!</strong> Your unsaved edits and the external changes on
                disk don&apos;t overlap and merged cleanly with 0 conflicts.
              </span>
            </div>
          ) : (
            <div className="callout warn" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <AlertTriangle size={16} style={{ flexShrink: 0 }} />
                <span>
                  <strong>
                    {conflicts.length} conflicting hunk{conflicts.length === 1 ? "" : "s"}
                  </strong>{" "}
                  — both you and disk edited the same lines. Pick a resolution per hunk, or insert
                  conflict markers into the editor.
                </span>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <button type="button" className="btn btn-sm" onClick={() => setAll("ours")}>
                  Keep All Yours
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setAll("theirs")}>
                  Take All Disk
                </button>
              </div>
            </div>
          )}

          {mergeResult.diskDiff && (
            <details open={!mergeResult.hasConflicts}>
              <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--ink-2)", fontWeight: 600 }}>
                What changed on disk (Base → Disk)
              </summary>
              <pre className="code-block" style={{ marginTop: 6, maxHeight: 220 }}>
                {mergeResult.diskDiff}
              </pre>
            </details>
          )}

          {conflicts.map((c, idx) => {
            const current = choices[c.id] ?? "theirs";
            return (
              <div key={c.id} className="merge-hunk">
                <div className="merge-hunk-head">
                  <strong>Conflict #{idx + 1}</strong>
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                    {(
                      [
                        ["ours", "Use Yours"],
                        ["theirs", "Use Disk"],
                        ["both_ours_first", "Both (Yours → Disk)"],
                        ["both_theirs_first", "Both (Disk → Yours)"],
                      ] as Array<[ConflictChoice, string]>
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        className={`btn btn-sm ${current === key ? "btn-primary" : ""}`}
                        onClick={() => setChoices((prev) => ({ ...prev, [c.id]: key }))}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="merge-cols">
                  <div className={`merge-col ${current === "ours" ? "selected" : ""}`}>
                    <div className="merge-col-label">Yours (Editor)</div>
                    <pre className="merge-pre">{c.ours || "(deleted)"}</pre>
                  </div>
                  <div className={`merge-col ${current === "theirs" ? "selected" : ""}`}>
                    <div className="merge-col-label">Disk (External)</div>
                    <pre className="merge-pre">{c.theirs || "(deleted)"}</pre>
                  </div>
                </div>
              </div>
            );
          })}

          <details>
            <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--ink-2)" }}>
              Preview full merged file
            </summary>
            <pre className="code-block" style={{ marginTop: 6, maxHeight: 240 }}>
              {resolvedContent}
            </pre>
          </details>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          {mergeResult.hasConflicts && (
            <button
              type="button"
              className="btn"
              onClick={() => onInsertMarkers(mergeResult.mergedContent)}
              title="Put <<<<<<< / ======= / >>>>>>> markers directly in the editor"
            >
              Insert Conflict Markers
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onApply(resolvedContent)}
          >
            <GitMerge size={13} />
            Apply Merged Result
          </button>
        </div>
      </div>
    </div>
  );
};
