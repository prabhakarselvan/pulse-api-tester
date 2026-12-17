// CodeMirror support for `{{variables}}` in editable bodies and scripts:
// colour each reference by whether it resolves, show its value and scope on
// hover, and complete names after `{{`.

import { type Extension, StateEffect } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { DYNAMIC_VARS } from "./dynamic";
import { displayValue, rankSuggestions, SCOPE_LABEL, type VarIndex } from "./varIndex";

/** Dispatch to recolour after the variables themselves changed. */
export const refreshVars = StateEffect.define<null>();

const VAR_RE = /\{\{([^{}\n]+?)\}\}/g;

const okMark = Decoration.mark({ class: "cm-var cm-var-ok" });
const dynMark = Decoration.mark({ class: "cm-var cm-var-dynamic" });
const missingMark = Decoration.mark({ class: "cm-var cm-var-missing" });

function buildMarks(view: EditorView, getIndex: () => VarIndex | undefined): DecorationSet {
  const index = getIndex();
  if (!index) return Decoration.none;
  const ranges = [];
  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);
    for (const m of text.matchAll(VAR_RE)) {
      const start = from + (m.index ?? 0);
      const info = index.get(m[1]);
      ranges.push((info ? (info.kind === "dynamic" ? dynMark : okMark) : missingMark).range(start, start + m[0].length));
    }
  }
  return Decoration.set(ranges, true);
}

function el(tag: string, cls: string, text?: string) {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** The hover card's content for `{{name}}` (also used by plain inputs). */
export function varCardDom(name: string, index: VarIndex | undefined): HTMLElement {
  const info = index?.get(name);
  const box = el("div", "pulse-var-card");
  const head = el("div", "pulse-var-card-head");
  head.append(el("span", "pulse-var-card-name", name));
  head.append(
    el(
      "span",
      `pulse-var-card-scope ${info ? `is-${info.kind}` : "is-missing"}`,
      info ? (info.kind === "dynamic" ? "Dynamic" : `${SCOPE_LABEL[info.kind]} · ${info.source}`) : "Not defined",
    ),
  );
  box.append(head);
  if (!info) {
    box.append(
      el(
        "div",
        "pulse-var-card-note",
        name.startsWith("$")
          ? "Pulse doesn't generate this dynamic variable, so it is sent as typed."
          : "Not in the selected environment, this request's collection or globals — it is sent as typed.",
      ),
    );
  } else if (info.kind === "dynamic") {
    box.append(el("div", "pulse-var-card-note", `${info.description}. A new value is generated on every send.`));
  } else {
    box.append(el("div", `pulse-var-card-value${info.value ? "" : " is-empty"}`, info.value ? displayValue(info) : "(empty)"));
  }
  return box;
}

/** Find the `{{…}}` token covering `pos` on its line, if any. */
function tokenAt(view: EditorView, pos: number): { from: number; to: number; name: string } | null {
  const line = view.state.doc.lineAt(pos);
  for (const m of line.text.matchAll(VAR_RE)) {
    const from = line.from + (m.index ?? 0);
    const to = from + m[0].length;
    if (pos >= from && pos <= to) return { from, to, name: m[1] };
  }
  return null;
}

/** `{{` completion: defined variables first, then dynamic ones. */
export function varCompletionSource(getIndex: () => VarIndex | undefined) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/\{\{[^{}\s]*$/);
    if (!m) return null;
    const index = getIndex();
    const from = m.from + 2;
    const typed = m.text.slice(2);
    const closeAfter = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2) === "}}";
    const apply = (name: string) => (closeAfter ? name : `${name}}}`);
    const dynamic = new Map(DYNAMIC_VARS.map((d) => [d.name, d.description]));
    const names = rankSuggestions([...(index?.names ?? []), ...dynamic.keys()], typed, 60);
    const options: Completion[] = names.map((name) => {
      const d = dynamic.get(name);
      if (d !== undefined && !index?.names.includes(name)) {
        return { label: name, apply: apply(name), type: "constant", detail: "dynamic", info: d };
      }
      const info = index!.get(name)!;
      return {
        label: name,
        apply: apply(name),
        type: "variable",
        detail: SCOPE_LABEL[info.kind],
        info: info.secret ? "secret value" : displayValue(info, 80) || "(empty)",
      };
    });
    // Our own ranking (no fuzzy re-filtering), recomputed as you type.
    return options.length ? { from, options, filter: false } : null;
  };
}

const theme = EditorView.baseTheme({
  ".cm-var": { borderRadius: "3px", padding: "0 1px" },
  "&light .cm-var-ok": { color: "#4f46e5", backgroundColor: "rgba(99,102,241,0.10)" },
  "&dark .cm-var-ok": { color: "#a5b4fc", backgroundColor: "rgba(129,140,248,0.14)" },
  "&light .cm-var-dynamic": { color: "#0e7490", backgroundColor: "rgba(6,182,212,0.10)" },
  "&dark .cm-var-dynamic": { color: "#67e8f9", backgroundColor: "rgba(34,211,238,0.12)" },
  "&light .cm-var-missing": { color: "#e11d48", backgroundColor: "rgba(244,63,94,0.10)" },
  "&dark .cm-var-missing": { color: "#fda4af", backgroundColor: "rgba(251,113,133,0.14)" },
  ".cm-tooltip.cm-tooltip-hover": { border: "none", backgroundColor: "transparent" },
});

/** Highlight + hover for `{{variables}}`. Completion is added by the caller,
 *  which owns the editor's single autocompletion() configuration. */
export function variableExtensions(getIndex: () => VarIndex | undefined): Extension {
  const marks = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildMarks(view, getIndex);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || u.transactions.some((t) => t.effects.some((e) => e.is(refreshVars)))) {
          this.decorations = buildMarks(u.view, getIndex);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
  const hover = hoverTooltip((view, pos) => {
    const tok = tokenAt(view, pos);
    if (!tok) return null;
    return { pos: tok.from, end: tok.to, above: true, create: () => ({ dom: varCardDom(tok.name, getIndex()) }) };
  });
  return [marks, hover, theme];
}
