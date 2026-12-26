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

interface ReviewOverlayState extends ReviewOverlayPayload {
  decorations: DecorationSet;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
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
    const cls = `${this.isPill ? "cm-review-suggestion-pill" : "cm-review-suggestion-ins"}${
      this.isSelected ? " is-selected" : ""
    }`;
    const span = el("span", cls, this.text);
    span.title = "Suggested change — click to inspect in Reviews";
    span.setAttribute("data-review-id", this.itemId);
    span.onmousedown = (e) => {
      if (e.button === 0) {
        e.preventDefault();
        e.stopPropagation();
      }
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
  if (!payload.visible || payload.items.length === 0) return Decoration.none;

  const entries: Array<{ from: number; to: number; deco: Decoration }> = [];
  const openAnchored = payload.items
    .filter(
      (i): i is ResolvedReviewItem & { resolvedAnchor: NonNullable<ResolvedReviewItem["resolvedAnchor"]> } =>
        i.status === "open" && i.resolvedAnchor !== null
    )
    .sort((a, b) => a.resolvedAnchor.from - b.resolvedAnchor.from);

  const widgetRanges: Array<{ from: number; to: number }> = [];
  const overlaps = (from: number, to: number) => widgetRanges.some((r) => from < r.to && to > r.from);

  for (const item of openAnchored) {
    const from = Math.max(0, Math.min(item.resolvedAnchor.from, docLength));
    const to = Math.max(from, Math.min(item.resolvedAnchor.to, docLength));
    if (from >= to) continue;

    const sel = item.id === payload.selectedId ? " is-selected" : "";
    const attrs = { "data-review-id": item.id };

    if (item.kind === "comment" || typeof item.replacement !== "string") {
      const high = item.severity === "high" ? " is-high" : "";
      entries.push({ from, to, deco: Decoration.mark({ class: `cm-review-comment-mark${sel}${high}`, attributes: attrs }) });
      continue;
    }

    const matched = item.resolvedAnchor.matchedText;
    const rep = item.replacement;
    const inlineDiff = !overlaps(from, to) && matched.length <= 240 && rep.length <= 240 && !rep.includes("\n");

    if (inlineDiff) {
      widgetRanges.push({ from, to });
      entries.push({ from, to, deco: Decoration.mark({ class: `cm-review-suggestion-span${sel}`, attributes: attrs }) });
      let cursor = from;
      for (const seg of computeInlineDiff(matched, rep)) {
        if (seg.type === "equal") {
          cursor += seg.text.length;
        } else if (seg.type === "del") {
          const dFrom = Math.max(from, Math.min(cursor, to));
          const dTo = Math.max(dFrom, Math.min(cursor + seg.text.length, to));
          if (dTo > dFrom) {
            entries.push({ from: dFrom, to: dTo, deco: Decoration.mark({ class: `cm-review-suggestion-del${sel}`, attributes: attrs }) });
          }
          cursor += seg.text.length;
        } else {
          const pos = Math.max(from, Math.min(cursor, to));
          entries.push({
            from: pos,
            to: pos,
            deco: Decoration.widget({
              widget: new SuggestionInsertWidget(seg.text, item.id, Boolean(sel), false, onWidgetClick),
              side: 1,
            }),
          });
        }
      }
    } else {
      entries.push({ from, to, deco: Decoration.mark({ class: `cm-review-suggestion-del${sel}`, attributes: attrs }) });
      if (!overlaps(from, to)) {
        widgetRanges.push({ from, to });
        const label = rep === "" ? "delete" : rep.length > 32 ? "→ suggested edit" : `→ ${rep.replace(/\s+/g, " ").trim()}`;
        entries.push({
          from: to,
          to,
          deco: Decoration.widget({
            widget: new SuggestionInsertWidget(label, item.id, Boolean(sel), true, onWidgetClick),
            side: 1,
          }),
        });
      }
    }
  }

  entries.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const e of entries) builder.add(e.from, e.to, e.deco);
  return builder.finish();
}

function makeTipBtn(
  view: EditorView,
  label: string,
  cls: string,
  action: () => void,
  title?: string
): HTMLButtonElement {
  const btn = el("button", `cm-review-tip-btn ${cls}`, label);
  btn.type = "button";
  if (title) btn.title = title;
  btn.onmousedown = (e) => {
    if (e.button === 0) e.preventDefault();
  };
  btn.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    view.dispatch({ effects: closeHoverTooltips });
    action();
  };
  return btn;
}

function createTooltipDom(
  view: EditorView,
  items: ResolvedReviewItem[],
  callbacks: ReviewOverlayCallbacks
): HTMLElement {
  const root = el("div", "cm-review-tooltip");

  for (const item of items.slice(0, 3)) {
    const card = el("div", "cm-review-tooltip-card");
    const head = el("div", "cm-review-tooltip-head");
    head.append(
      el("span", `cm-review-tip-badge ${item.kind}`, item.kind === "suggestion" ? "Suggestion" : "Comment")
    );
    if (item.category) head.append(el("span", "cm-review-tip-meta", item.category));
    if (item.severity === "high") head.append(el("span", "cm-review-tip-badge high", "High"));
    head.append(el("span", "cm-review-tip-author", item.author));
    card.append(head);

    if (item.title) card.append(el("div", "cm-review-tooltip-title", item.title));

    const canAccept = item.kind === "suggestion" && typeof item.replacement === "string";
    if (canAccept && item.resolvedAnchor) {
      const diffEl = el("div", "cm-review-tooltip-diff");
      for (const seg of computeInlineDiff(item.resolvedAnchor.matchedText, item.replacement!)) {
        diffEl.append(el("span", seg.type === "equal" ? "" : `diff-${seg.type}`, seg.text));
      }
      card.append(diffEl);
    }

    if (item.comment) {
      card.append(
        el("div", "cm-review-tooltip-body", item.comment.length > 260 ? `${item.comment.slice(0, 257)}…` : item.comment)
      );
    }

    const actions = el("div", "cm-review-tooltip-actions");
    if (item.kind === "suggestion" && item.resolvedAnchor) {
      if (canAccept && !item.resolvedAnchor.ambiguous) {
        actions.append(
          makeTipBtn(view, item.replacement === "" ? "Accept deletion" : "Accept", "accept", () =>
            callbacks.onAccept(item, item.replacement!)
          )
        );
        for (const alt of (item.alternatives ?? []).slice(0, 2)) {
          const lbl = alt.length > 28 ? `→ "${alt.slice(0, 25)}…"` : `→ "${alt}"`;
          actions.append(makeTipBtn(view, lbl, "alt", () => callbacks.onAccept(item, alt), `Accept alternative: ${alt}`));
        }
      }
      actions.append(makeTipBtn(view, "Reject", "reject", () => callbacks.onReject(item)));
    } else {
      actions.append(makeTipBtn(view, "Resolve", "accept", () => callbacks.onResolve(item)));
    }
    actions.append(makeTipBtn(view, "Open in Reviews", "ghost", () => callbacks.onSelect(item.id, true)));
    card.append(actions);
    root.append(card);
  }

  if (items.length > 3) {
    root.append(el("div", "cm-review-tooltip-more", `+${items.length - 3} more review item(s) on this passage`));
  }
  return root;
}

export function createReviewOverlayExtension(callbacksRef: { current: ReviewOverlayCallbacks }): Extension {
  const onWidgetClick = (id: string) => callbacksRef.current.onSelect(id, true);

  const overlayField = StateField.define<ReviewOverlayState>({
    create: () => ({ items: [], selectedId: null, visible: true, decorations: Decoration.none }),
    update(value, tr) {
      for (const e of tr.effects) {
        if (e.is(setReviewOverlayEffect)) {
          return {
            ...e.value,
            decorations: buildReviewDecorations(tr.state.doc.length, e.value, onWidgetClick),
          };
        }
      }
      return tr.docChanged ? { ...value, decorations: value.decorations.map(tr.changes) } : value;
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
  });

  const tooltipExt = hoverTooltip(
    (view, pos): Tooltip | null => {
      const st = view.state.field(overlayField);
      if (!st.visible || st.items.length === 0) return null;
      const hits = st.items
        .filter((i) => i.status === "open" && i.resolvedAnchor && pos >= i.resolvedAnchor.from && pos <= i.resolvedAnchor.to)
        .sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === "suggestion" ? -1 : 1;
          return (a.resolvedAnchor!.to - a.resolvedAnchor!.from) - (b.resolvedAnchor!.to - b.resolvedAnchor!.from);
        });
      if (hits.length === 0) return null;
      const primary = hits[0].resolvedAnchor!;
      return {
        pos: primary.from,
        end: primary.to,
        above: true,
        create: () => ({ dom: createTooltipDom(view, hits, callbacksRef.current) }),
      };
    },
    { hoverTime: 260, hideOnChange: true }
  );

  const clickSelectExt = EditorView.domEventHandlers({
    click(event, view) {
      if (event.button !== 0) return false;
      const st = view.state.field(overlayField);
      if (!st.visible || st.items.length === 0) return false;
      const reviewEl = (event.target as HTMLElement | null)?.closest?.("[data-review-id]");
      const id = reviewEl?.getAttribute("data-review-id");
      if (id) {
        callbacksRef.current.onSelect(id, false);
        return false;
      }
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      const hit =
        pos !== null
          ? st.items.find((i) => i.status === "open" && i.resolvedAnchor && pos >= i.resolvedAnchor.from && pos <= i.resolvedAnchor.to)
          : undefined;
      if (hit) callbacksRef.current.onSelect(hit.id, false);
      return false;
    },
  });

  return [overlayField, tooltipExt, clickSelectExt];
}
