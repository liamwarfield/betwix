import { RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import {
  closeHoverTooltips,
  Decoration,
  EditorView,
  hoverTooltip,
  WidgetType,
  type DecorationSet,
  type Tooltip,
} from "@codemirror/view";
import type { ResolvedReviewItem } from "../shared/types";
import { computeInlineDiff } from "../shared/reviewAnchor";

export interface ReviewOverlayPayload {
  items: ResolvedReviewItem[];
  selectedId: string | null;
  visible: boolean;
}

export interface ReviewOverlayCallbacks {
  onSelect: (id: string, openPanel?: boolean) => void;
  onAccept: (item: ResolvedReviewItem, replacementText: string) => void;
  onReject: (item: ResolvedReviewItem) => void;
  onResolve: (item: ResolvedReviewItem) => void;
}

export const setReviewOverlayEffect = StateEffect.define<ReviewOverlayPayload>();

interface ReviewOverlayState {
  items: ResolvedReviewItem[];
  selectedId: string | null;
  visible: boolean;
  decorations: DecorationSet;
}

class SuggestionInsertWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly itemId: string,
    readonly isSelected: boolean,
    readonly isPill: boolean,
    readonly onClick: (id: string) => void
  ) {
    super();
  }

  eq(other: SuggestionInsertWidget): boolean {
    return (
      other.text === this.text &&
      other.itemId === this.itemId &&
      other.isSelected === this.isSelected &&
      other.isPill === this.isPill
    );
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = [
      this.isPill ? "cm-review-suggestion-pill" : "cm-review-suggestion-ins",
      this.isSelected ? "is-selected" : "",
    ]
      .filter(Boolean)
      .join(" ");
    span.textContent = this.text;
    span.title = "Suggested change — click to inspect in Reviews";
    span.setAttribute("data-review-id", this.itemId);
    span.onmousedown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
    };
    span.onclick = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      this.onClick(this.itemId);
    };
    return span;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function buildReviewDecorations(
  docLength: number,
  payload: ReviewOverlayPayload,
  onWidgetClick: (id: string) => void
): DecorationSet {
  if (!payload.visible || payload.items.length === 0) {
    return Decoration.none;
  }

  const entries: Array<{ from: number; to: number; deco: Decoration }> = [];
  const openAnchored = payload.items
    .filter(
      (item): item is ResolvedReviewItem & { resolvedAnchor: NonNullable<ResolvedReviewItem["resolvedAnchor"]> } =>
        item.status === "open" && item.resolvedAnchor !== null
    )
    .sort((a, b) => a.resolvedAnchor.from - b.resolvedAnchor.from);

  const widgetRanges: Array<{ from: number; to: number }> = [];
  const overlapsWidgetRange = (from: number, to: number) =>
    widgetRanges.some((r) => from < r.to && to > r.from);

  for (const item of openAnchored) {
    const from = Math.max(0, Math.min(item.resolvedAnchor.from, docLength));
    const to = Math.max(from, Math.min(item.resolvedAnchor.to, docLength));
    if (from >= to) continue;

    const isSelected = item.id === payload.selectedId;

    // Render comments (and malformed suggestions missing `replacement`) as highlight marks
    if (item.kind === "comment" || typeof item.replacement !== "string") {
      entries.push({
        from,
        to,
        deco: Decoration.mark({
          class: `cm-review-comment-mark${isSelected ? " is-selected" : ""}${
            item.severity === "high" ? " is-high" : ""
          }`,
          attributes: { "data-review-id": item.id },
        }),
      });
      continue;
    }

    const matchedText = item.resolvedAnchor.matchedText;
    const replacement = item.replacement;
    const canShowInlineDiff =
      !overlapsWidgetRange(from, to) &&
      matchedText.length <= 240 &&
      replacement.length <= 240 &&
      !replacement.includes("\n");

    if (canShowInlineDiff) {
      widgetRanges.push({ from, to });
      entries.push({
        from,
        to,
        deco: Decoration.mark({
          class: `cm-review-suggestion-span${isSelected ? " is-selected" : ""}`,
          attributes: { "data-review-id": item.id },
        }),
      });

      const segs = computeInlineDiff(matchedText, replacement);
      let cursor = from;
      for (const seg of segs) {
        if (seg.type === "equal") {
          cursor += seg.text.length;
        } else if (seg.type === "del") {
          const delFrom = Math.max(from, Math.min(cursor, to));
          const delTo = Math.max(delFrom, Math.min(cursor + seg.text.length, to));
          if (delTo > delFrom) {
            entries.push({
              from: delFrom,
              to: delTo,
              deco: Decoration.mark({
                class: `cm-review-suggestion-del${isSelected ? " is-selected" : ""}`,
                attributes: { "data-review-id": item.id },
              }),
            });
          }
          cursor += seg.text.length;
        } else if (seg.type === "ins") {
          const pos = Math.max(from, Math.min(cursor, to));
          entries.push({
            from: pos,
            to: pos,
            deco: Decoration.widget({
              widget: new SuggestionInsertWidget(
                seg.text,
                item.id,
                isSelected,
                false,
                onWidgetClick
              ),
              side: 1,
            }),
          });
        }
      }
    } else {
      entries.push({
        from,
        to,
        deco: Decoration.mark({
          class: `cm-review-suggestion-del${isSelected ? " is-selected" : ""}`,
          attributes: { "data-review-id": item.id },
        }),
      });
      if (!overlapsWidgetRange(from, to)) {
        widgetRanges.push({ from, to });
        const pillLabel =
          replacement === ""
            ? "delete"
            : replacement.length > 32
              ? "→ suggested edit"
              : `→ ${replacement.replace(/\s+/g, " ").trim()}`;
        entries.push({
          from: to,
          to,
          deco: Decoration.widget({
            widget: new SuggestionInsertWidget(
              pillLabel,
              item.id,
              isSelected,
              true,
              onWidgetClick
            ),
            side: 1,
          }),
        });
      }
    }
  }

  entries.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);

  const builder = new RangeSetBuilder<Decoration>();
  for (const e of entries) {
    builder.add(e.from, e.to, e.deco);
  }
  return builder.finish();
}

function wireTooltipButton(
  btn: HTMLButtonElement,
  view: EditorView,
  action: () => void
): void {
  // Prevent stealing editor focus on primary press without firing on right-click
  btn.onmousedown = (e) => {
    if (e.button === 0) e.preventDefault();
  };
  btn.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    view.dispatch({ effects: closeHoverTooltips });
    action();
  };
}

function createTooltipDom(
  view: EditorView,
  items: ResolvedReviewItem[],
  callbacks: ReviewOverlayCallbacks
): HTMLElement {
  const root = document.createElement("div");
  root.className = "cm-review-tooltip";

  for (const item of items.slice(0, 3)) {
    const card = document.createElement("div");
    card.className = "cm-review-tooltip-card";

    const head = document.createElement("div");
    head.className = "cm-review-tooltip-head";

    const kindBadge = document.createElement("span");
    kindBadge.className = `cm-review-tip-badge ${item.kind === "suggestion" ? "suggestion" : "comment"}`;
    kindBadge.textContent = item.kind === "suggestion" ? "Suggestion" : "Comment";
    head.appendChild(kindBadge);

    if (item.category) {
      const catBadge = document.createElement("span");
      catBadge.className = "cm-review-tip-meta";
      catBadge.textContent = item.category;
      head.appendChild(catBadge);
    }

    if (item.severity === "high") {
      const highBadge = document.createElement("span");
      highBadge.className = "cm-review-tip-badge high";
      highBadge.textContent = "High";
      head.appendChild(highBadge);
    }

    const author = document.createElement("span");
    author.className = "cm-review-tip-author";
    author.textContent = item.author;
    head.appendChild(author);

    card.appendChild(head);

    if (item.title) {
      const titleEl = document.createElement("div");
      titleEl.className = "cm-review-tooltip-title";
      titleEl.textContent = item.title;
      card.appendChild(titleEl);
    }

    const hasValidReplacement = item.kind === "suggestion" && typeof item.replacement === "string";

    if (hasValidReplacement && item.resolvedAnchor) {
      const diffEl = document.createElement("div");
      diffEl.className = "cm-review-tooltip-diff";
      const segs = computeInlineDiff(item.resolvedAnchor.matchedText, item.replacement!);
      for (const seg of segs) {
        const s = document.createElement("span");
        if (seg.type === "del") s.className = "diff-del";
        else if (seg.type === "ins") s.className = "diff-ins";
        s.textContent = seg.text;
        diffEl.appendChild(s);
      }
      card.appendChild(diffEl);
    }

    if (item.comment) {
      const body = document.createElement("div");
      body.className = "cm-review-tooltip-body";
      body.textContent =
        item.comment.length > 260 ? `${item.comment.slice(0, 257)}…` : item.comment;
      card.appendChild(body);
    }

    const actions = document.createElement("div");
    actions.className = "cm-review-tooltip-actions";

    if (item.kind === "suggestion" && item.resolvedAnchor) {
      if (hasValidReplacement && !item.resolvedAnchor.ambiguous) {
        const acceptBtn = document.createElement("button");
        acceptBtn.type = "button";
        acceptBtn.className = "cm-review-tip-btn accept";
        acceptBtn.textContent = item.replacement === "" ? "Accept deletion" : "Accept";
        wireTooltipButton(acceptBtn, view, () => callbacks.onAccept(item, item.replacement!));
        actions.appendChild(acceptBtn);

        if (item.alternatives && item.alternatives.length > 0) {
          for (const alt of item.alternatives.slice(0, 2)) {
            const altBtn = document.createElement("button");
            altBtn.type = "button";
            altBtn.className = "cm-review-tip-btn alt";
            altBtn.textContent = alt.length > 28 ? `→ "${alt.slice(0, 25)}…"` : `→ "${alt}"`;
            altBtn.title = `Accept alternative: ${alt}`;
            wireTooltipButton(altBtn, view, () => callbacks.onAccept(item, alt));
            actions.appendChild(altBtn);
          }
        }
      }

      const rejectBtn = document.createElement("button");
      rejectBtn.type = "button";
      rejectBtn.className = "cm-review-tip-btn reject";
      rejectBtn.textContent = "Reject";
      wireTooltipButton(rejectBtn, view, () => callbacks.onReject(item));
      actions.appendChild(rejectBtn);
    } else {
      const resolveBtn = document.createElement("button");
      resolveBtn.type = "button";
      resolveBtn.className = "cm-review-tip-btn accept";
      resolveBtn.textContent = "Resolve";
      wireTooltipButton(resolveBtn, view, () => callbacks.onResolve(item));
      actions.appendChild(resolveBtn);
    }

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "cm-review-tip-btn ghost";
    openBtn.textContent = "Open in Reviews";
    wireTooltipButton(openBtn, view, () => callbacks.onSelect(item.id, true));
    actions.appendChild(openBtn);

    card.appendChild(actions);
    root.appendChild(card);
  }

  if (items.length > 3) {
    const more = document.createElement("div");
    more.className = "cm-review-tooltip-more";
    more.textContent = `+${items.length - 3} more review item(s) on this passage`;
    root.appendChild(more);
  }

  return root;
}

export function createReviewOverlayExtension(
  callbacksRef: { current: ReviewOverlayCallbacks }
): Extension {
  const onWidgetClick = (id: string) => {
    callbacksRef.current.onSelect(id, true);
  };

  const overlayField = StateField.define<ReviewOverlayState>({
    create() {
      return {
        items: [],
        selectedId: null,
        visible: true,
        decorations: Decoration.none,
      };
    },
    update(value, tr) {
      let nextItems = value.items;
      let nextSelected = value.selectedId;
      let nextVisible = value.visible;
      let changed = false;

      for (const e of tr.effects) {
        if (e.is(setReviewOverlayEffect)) {
          nextItems = e.value.items;
          nextSelected = e.value.selectedId;
          nextVisible = e.value.visible;
          changed = true;
        }
      }

      if (changed) {
        return {
          items: nextItems,
          selectedId: nextSelected,
          visible: nextVisible,
          decorations: buildReviewDecorations(
            tr.state.doc.length,
            { items: nextItems, selectedId: nextSelected, visible: nextVisible },
            onWidgetClick
          ),
        };
      }

      if (tr.docChanged) {
        return {
          ...value,
          decorations: value.decorations.map(tr.changes),
        };
      }

      return value;
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
  });

  const tooltipExt = hoverTooltip(
    (view, pos): Tooltip | null => {
      const st = view.state.field(overlayField);
      if (!st.visible || st.items.length === 0) return null;

      const hits = st.items.filter(
        (item) =>
          item.status === "open" &&
          item.resolvedAnchor !== null &&
          pos >= item.resolvedAnchor.from &&
          pos <= item.resolvedAnchor.to
      );
      if (hits.length === 0) return null;

      hits.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "suggestion" ? -1 : 1;
        const lenA = (a.resolvedAnchor?.to ?? 0) - (a.resolvedAnchor?.from ?? 0);
        const lenB = (b.resolvedAnchor?.to ?? 0) - (b.resolvedAnchor?.from ?? 0);
        return lenA - lenB;
      });

      const primary = hits[0].resolvedAnchor!;
      return {
        pos: primary.from,
        end: primary.to,
        above: true,
        create: () => ({
          dom: createTooltipDom(view, hits, callbacksRef.current),
        }),
      };
    },
    { hoverTime: 260, hideOnChange: true }
  );

  const clickSelectExt = EditorView.domEventHandlers({
    click(event, view) {
      if (event.button !== 0) return false;
      const st = view.state.field(overlayField);
      if (!st.visible || st.items.length === 0) return false;
      const target = event.target as HTMLElement | null;
      const reviewEl = target?.closest?.("[data-review-id]") as HTMLElement | null;
      if (reviewEl) {
        const id = reviewEl.getAttribute("data-review-id");
        if (id) {
          callbacksRef.current.onSelect(id, false);
        }
        return false;
      }
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) return false;
      const hit = st.items.find(
        (item) =>
          item.status === "open" &&
          item.resolvedAnchor !== null &&
          pos >= item.resolvedAnchor.from &&
          pos <= item.resolvedAnchor.to
      );
      if (hit) {
        callbacksRef.current.onSelect(hit.id, false);
      }
      return false;
    },
  });

  return [overlayField, tooltipExt, clickSelectExt];
}
