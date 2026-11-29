import { RangeSetBuilder, StateField, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";

export interface ConflictBlock {
  index: number;
  from: number; // start of `<<<<<<<` line
  to: number; // end of `>>>>>>>` line (not including trailing newline)
  startLine: number; // 1-based
  endLine: number; // 1-based
  headerStart: number;
  headerEnd: number;
  sepStart: number;
  sepEnd: number;
  footerStart: number;
  footerEnd: number;
  baseStart: number | null;
  currentText: string;
  incomingText: string;
  isConflict: boolean; // true = overlapping conflict, false = clean incoming disk change
  currentLabel: string;
  incomingLabel: string;
}

export type BlockResolution = "current" | "incoming" | "both_current_first" | "both_incoming_first";

export function parseConflictBlocks(doc: Text): ConflictBlock[] {
  const blocks: ConflictBlock[] = [];
  let lineNo = 1;
  const totalLines = doc.lines;

  while (lineNo <= totalLines) {
    const line = doc.line(lineNo);
    if (!line.text.startsWith("<<<<<<<")) {
      lineNo++;
      continue;
    }

    const startLine = lineNo;
    const headerStart = line.from;
    const headerEnd = line.to;
    const currentLabel = line.text.slice(7).trim() || "Current Change";

    let baseStart: number | null = null;
    let sepLineNo = -1;
    let footerLineNo = -1;

    for (let j = lineNo + 1; j <= totalLines; j++) {
      const l = doc.line(j);
      if (l.text.startsWith("<<<<<<<")) {
        // Malformed nested start — abort this block
        break;
      }
      if (l.text.startsWith("|||||||") && sepLineNo === -1 && baseStart === null) {
        baseStart = l.from;
      } else if (l.text === "=======" && sepLineNo === -1) {
        sepLineNo = j;
      } else if (l.text.startsWith(">>>>>>>") && sepLineNo !== -1) {
        footerLineNo = j;
        break;
      }
    }

    if (sepLineNo === -1 || footerLineNo === -1) {
      lineNo++;
      continue;
    }

    const sepLine = doc.line(sepLineNo);
    const footerLine = doc.line(footerLineNo);
    const incomingLabel = footerLine.text.slice(7).trim() || "Incoming Change";

    const currentEndPos = baseStart !== null ? Math.max(headerEnd, baseStart - 1) : sepLine.from - 1;
    const currentText =
      currentEndPos > headerEnd ? doc.sliceString(headerEnd + 1, currentEndPos) : "";

    const incomingText =
      footerLine.from - 1 > sepLine.to
        ? doc.sliceString(sepLine.to + 1, footerLine.from - 1)
        : "";

    const isConflict =
      !/incoming \(disk\)/i.test(incomingLabel) || /conflict/i.test(incomingLabel);

    blocks.push({
      index: blocks.length,
      from: headerStart,
      to: footerLine.to,
      startLine,
      endLine: footerLineNo,
      headerStart,
      headerEnd,
      sepStart: sepLine.from,
      sepEnd: sepLine.to,
      footerStart: footerLine.from,
      footerEnd: footerLine.to,
      baseStart,
      currentText,
      incomingText,
      isConflict,
      currentLabel,
      incomingLabel,
    });

    lineNo = footerLineNo + 1;
  }

  return blocks;
}

/**
 * Compute exact replacement text + document range for resolving a single block.
 * Cleanly removes trailing newline when the chosen side is empty (a deletion).
 */
export function buildBlockResolutionChange(
  doc: Text,
  block: ConflictBlock,
  choice: BlockResolution
): { from: number; to: number; insert: string } {
  let insert: string;
  if (choice === "current") {
    insert = block.currentText;
  } else if (choice === "incoming") {
    insert = block.incomingText;
  } else if (choice === "both_current_first") {
    insert = [block.currentText, block.incomingText].filter((s) => s.length > 0).join("\n");
  } else {
    insert = [block.incomingText, block.currentText].filter((s) => s.length > 0).join("\n");
  }

  let from = block.from;
  let to = block.to;
  // If replacing with empty text (pure deletion), consume the trailing newline so we don't leave a blank line
  if (insert === "") {
    if (to < doc.length && doc.sliceString(to, to + 1) === "\n") {
      to += 1;
    } else if (from > 0 && doc.sliceString(from - 1, from) === "\n") {
      from -= 1;
    }
  }
  return { from, to, insert };
}

export function resolveSingleConflictBlock(
  view: EditorView,
  blockIndex: number,
  choice: BlockResolution
): void {
  const blocks = parseConflictBlocks(view.state.doc);
  const block = blocks[blockIndex];
  if (!block) return;
  const change = buildBlockResolutionChange(view.state.doc, block, choice);
  view.dispatch({
    changes: change,
    selection: { anchor: change.from + change.insert.length },
    annotations: isolateHistory.of("full"),
  });
  view.focus();
}

export function resolveAllConflictBlocks(
  view: EditorView,
  mode: "incoming" | "current" | "clean_incoming"
): number {
  const blocks = parseConflictBlocks(view.state.doc);
  const targets =
    mode === "clean_incoming" ? blocks.filter((b) => !b.isConflict) : blocks;
  if (targets.length === 0) return 0;

  const choice: BlockResolution = mode === "current" ? "current" : "incoming";
  const changes = targets.map((b) => buildBlockResolutionChange(view.state.doc, b, choice));
  view.dispatch({
    changes,
    annotations: isolateHistory.of("full"),
  });
  view.focus();
  return targets.length;
}

class MergeCodeLensWidget extends WidgetType {
  constructor(
    readonly blockIndex: number,
    readonly isConflict: boolean,
    readonly currentLabel: string,
    readonly incomingLabel: string
  ) {
    super();
  }

  eq(other: MergeCodeLensWidget): boolean {
    return (
      other.blockIndex === this.blockIndex &&
      other.isConflict === this.isConflict &&
      other.currentLabel === this.currentLabel &&
      other.incomingLabel === this.incomingLabel
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const bar = document.createElement("div");
    bar.className = `cm-merge-codelens ${this.isConflict ? "is-conflict" : "is-incoming"}`;

    const actions = document.createElement("div");
    actions.className = "cm-merge-codelens-actions";

    const addBtn = (label: string, choice: BlockResolution, cls = "") => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `cm-merge-lens-btn ${cls}`;
      btn.textContent = label;
      btn.onmousedown = (e) => {
        e.preventDefault();
        resolveSingleConflictBlock(view, this.blockIndex, choice);
      };
      actions.appendChild(btn);
    };

    addBtn("Accept Current", "current", "lens-current");
    addBtn("Accept Incoming", "incoming", "lens-incoming");
    addBtn("Accept Both", "both_current_first");

    const badge = document.createElement("span");
    badge.className = `cm-merge-lens-badge ${this.isConflict ? "conflict" : "incoming"}`;
    badge.textContent = this.isConflict ? "Conflict" : "Incoming Disk Change";

    bar.appendChild(actions);
    bar.appendChild(badge);
    return bar;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/**
 * Find the changed span inside a single line pair `(a, b)` via shared prefix & suffix
 * so tiny word edits (e.g. `theirohea` vs `their`) pop visually.
 */
function findInlineLineDiff(a: string, b: string): {
  aFrom: number;
  aTo: number;
  bFrom: number;
  bTo: number;
} | null {
  if (a === b) return null;
  let pre = 0;
  const minLen = Math.min(a.length, b.length);
  while (pre < minLen && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  ) {
    suf++;
  }
  const aTo = a.length - suf;
  const bTo = b.length - suf;
  if (aTo <= pre && bTo <= pre) return null;
  return { aFrom: pre, aTo, bFrom: pre, bTo };
}

function buildMergeDecorations(doc: Text): DecorationSet {
  const blocks = parseConflictBlocks(doc);
  if (blocks.length === 0) return Decoration.none;

  const entries: Array<{ from: number; to: number; deco: Decoration }> = [];

  const currentHeaderDeco = Decoration.line({ class: "cm-merge-current-header" });
  const currentLineDeco = Decoration.line({ class: "cm-merge-current-line" });
  const baseLineDeco = Decoration.line({ class: "cm-merge-base-line" });
  const sepLineDeco = Decoration.line({ class: "cm-merge-separator" });
  const incomingLineDeco = Decoration.line({ class: "cm-merge-incoming-line" });
  const incomingHeaderDeco = Decoration.line({ class: "cm-merge-incoming-header" });
  const currentDiffMark = Decoration.mark({ class: "cm-merge-current-diff" });
  const incomingDiffMark = Decoration.mark({ class: "cm-merge-incoming-diff" });

  for (const b of blocks) {
    // CodeLens action bar right above the `<<<<<<<` header line
    entries.push({
      from: b.headerStart,
      to: b.headerStart,
      deco: Decoration.widget({
        widget: new MergeCodeLensWidget(b.index, b.isConflict, b.currentLabel, b.incomingLabel),
        block: true,
        side: -1,
      }),
    });

    // Header `<<<<<<<`
    entries.push({ from: b.headerStart, to: b.headerStart, deco: currentHeaderDeco });

    // Current lines
    const sepLineNum = doc.lineAt(b.sepStart).number;
    const baseLineNum = b.baseStart !== null ? doc.lineAt(b.baseStart).number : null;
    const currentEndLineNum = baseLineNum !== null ? baseLineNum - 1 : sepLineNum - 1;

    const currentLines: Array<{ from: number; text: string }> = [];
    for (let ln = b.startLine + 1; ln <= currentEndLineNum; ln++) {
      const l = doc.line(ln);
      currentLines.push({ from: l.from, text: l.text });
      entries.push({ from: l.from, to: l.from, deco: currentLineDeco });
    }

    // Optional base section (`|||||||`)
    if (baseLineNum !== null) {
      for (let ln = baseLineNum; ln < sepLineNum; ln++) {
        const l = doc.line(ln);
        entries.push({ from: l.from, to: l.from, deco: baseLineDeco });
      }
    }

    // Separator `=======`
    entries.push({ from: b.sepStart, to: b.sepStart, deco: sepLineDeco });

    // Incoming lines
    const incomingLines: Array<{ from: number; text: string }> = [];
    for (let ln = sepLineNum + 1; ln < b.endLine; ln++) {
      const l = doc.line(ln);
      incomingLines.push({ from: l.from, text: l.text });
      entries.push({ from: l.from, to: l.from, deco: incomingLineDeco });
    }

    // Inline character diff emphasis when line counts match (up to 16 lines)
    if (currentLines.length > 0 && currentLines.length === incomingLines.length && currentLines.length <= 16) {
      for (let k = 0; k < currentLines.length; k++) {
        const d = findInlineLineDiff(currentLines[k].text, incomingLines[k].text);
        if (!d) continue;
        if (d.aTo > d.aFrom) {
          entries.push({
            from: currentLines[k].from + d.aFrom,
            to: currentLines[k].from + d.aTo,
            deco: currentDiffMark,
          });
        }
        if (d.bTo > d.bFrom) {
          entries.push({
            from: incomingLines[k].from + d.bFrom,
            to: incomingLines[k].from + d.bTo,
            deco: incomingDiffMark,
          });
        }
      }
    }

    // Footer `>>>>>>>`
    entries.push({ from: b.footerStart, to: b.footerStart, deco: incomingHeaderDeco });
  }

  // RangeSetBuilder requires decorations sorted by `from` then `startSide`
  entries.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);

  const builder = new RangeSetBuilder<Decoration>();
  for (const e of entries) {
    builder.add(e.from, e.to, e.deco);
  }
  return builder.finish();
}

export const mergeConflictDecorations = StateField.define<DecorationSet>({
  create(state) {
    return buildMergeDecorations(state.doc);
  },
  update(decos, tr) {
    if (!tr.docChanged) return decos;
    return buildMergeDecorations(tr.state.doc);
  },
  provide: (f) => EditorView.decorations.from(f),
});
