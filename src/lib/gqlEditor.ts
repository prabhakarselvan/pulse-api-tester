// CodeMirror support for GraphQL queries: highlighting, schema-aware
// completion, validation and hover docs (built on cm6-graphql and
// graphql-language-service). `{{variables}}` are masked before validation so
// Pulse templates never show up as syntax errors.

import { completion, getSchema, graphqlLanguageSupport, jump, offsetToPos, Position, posToOffset, schemaStateField, stateExtensions, updateSchema } from "cm6-graphql";
import { getDiagnostics, getHoverInformation } from "graphql-language-service";
import { linter, type Diagnostic } from "@codemirror/lint";
import { EditorView, hoverTooltip } from "@codemirror/view";
import type { Extension, Text } from "@codemirror/state";
import type { GraphQLSchema } from "graphql";

export { updateSchema };

/** `{{var}}` → a same-length `null…` so offsets line up; returns the masked ranges. */
export function maskTemplates(q: string): { text: string; ranges: [number, number][] } {
  const ranges: [number, number][] = [];
  const text = q.replace(/\{\{[^{}\n]*\}\}/g, (m: string, off: number) => {
    ranges.push([off, off + m.length]);
    return "null".padEnd(m.length, " ");
  });
  return { text, ranges };
}

const clamp = (doc: Text, n: number) => Math.max(0, Math.min(doc.length, n));

/** Diagnostics for a query (syntax only without a schema). */
export function gqlDiagnostics(doc: Text, schema: GraphQLSchema | undefined): Diagnostic[] {
  const { text, ranges } = maskTemplates(doc.toString());
  if (!text.trim()) return [];
  const out: Diagnostic[] = [];
  for (const d of getDiagnostics(text, schema)) {
    const from = clamp(doc, posToOffset(doc, new Position(d.range.start.line, d.range.start.character)));
    // The service's end position is one past the token (cm6-graphql corrects it the same way).
    let to = clamp(doc, posToOffset(doc, new Position(d.range.end.line, d.range.end.character - 1)));
    if (to <= from) to = Math.min(doc.length, from + 1);
    // Problems caused by a masked {{variable}} aren't real.
    if (ranges.some(([a, b]) => from < b && to > a)) continue;
    out.push({ from, to, severity: d.severity === 1 ? "error" : d.severity === 2 ? "warning" : "info", message: d.message });
  }
  return out;
}

const gqlLint = linter((view) => gqlDiagnostics(view.state.doc, getSchema(view.state) || undefined), {
  delay: 350,
  needsRefresh: (u) => u.startState.field(schemaStateField) !== u.state.field(schemaStateField),
});

function hoverText(contents: unknown): string {
  const raw = Array.isArray(contents)
    ? contents.map((c) => (typeof c === "string" ? c : (c as { value?: string }).value ?? "")).join("\n\n")
    : typeof contents === "string"
      ? contents
      : ((contents as { value?: string } | null)?.value ?? "");
  return raw.replace(/```(graphql)?\n?/g, "").trim();
}

const gqlHover = hoverTooltip((view, pos) => {
  const schema = getSchema(view.state);
  if (!schema) return null;
  const { text } = maskTemplates(view.state.doc.toString());
  let s = "";
  try {
    s = hoverText(getHoverInformation(schema, text, offsetToPos(view.state.doc, pos)));
  } catch {
    return null;
  }
  if (!s) return null;
  return {
    pos,
    above: true,
    create() {
      const dom = document.createElement("div");
      dom.className = "cm-gql-hover";
      dom.textContent = s;
      return { dom };
    },
  };
});

const hoverTheme = EditorView.baseTheme({
  ".cm-gql-hover": { padding: "6px 8px", maxWidth: "28rem", whiteSpace: "pre-wrap", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "11px", lineHeight: "1.45" },
});

/** Extensions for the query editor. Swap schemas later with `updateSchema(view, schema)`. */
export function gqlExtensions(schema: GraphQLSchema | null, onShowInDocs?: (field?: string, type?: string, parentType?: string) => void): Extension[] {
  return [graphqlLanguageSupport(), completion, jump, stateExtensions(schema ?? undefined, { onShowInDocs }), gqlLint, gqlHover, hoverTheme];
}
