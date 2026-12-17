// Search inside the workspace: request URLs, params, headers, bodies,
// scripts and docs, plus variables in environments, globals and
// collections. Secret values are never searched or shown.

import type { Collection, CollectionItem, HttpRequest, KeyValue, SavedEnvironment, SavedRequest } from "./types";

export type HitField = "URL" | "Params" | "Headers" | "Body" | "Pre-request script" | "Post-response script" | "Docs" | "Variable";

export interface ContentHit {
  kind: "request" | "saved" | "environment" | "globals" | "collection";
  name: string;
  /** Where it lives: "Shop API / Users", "Prod", "Globals" */
  path: string;
  field: HitField;
  /** Text around the first match in this field. */
  snippet: { before: string; match: string; after: string };
  method?: string;
  collectionId?: string;
  itemId?: string;
  savedId?: string;
  envId?: string;
}

export const MIN_QUERY = 3;
const CONTEXT = 28;

function snippetOf(text: string, needle: string): ContentHit["snippet"] | null {
  const i = text.toLowerCase().indexOf(needle);
  if (i < 0) return null;
  const flat = (s: string) => s.replace(/\s+/g, " ");
  const start = Math.max(0, i - CONTEXT);
  const end = Math.min(text.length, i + needle.length + CONTEXT);
  return {
    before: (start > 0 ? "…" : "") + flat(text.slice(start, i)),
    match: flat(text.slice(i, i + needle.length)),
    after: flat(text.slice(i + needle.length, end)) + (end < text.length ? "…" : ""),
  };
}

const rows = (kv: KeyValue[] | undefined, sep: string) =>
  (kv ?? []).filter((r) => r.key || r.value).map((r) => `${r.key}${sep}${r.secret ? "" : r.value}`).join("\n");

/** Every searchable field of a request, in the order they appear in the UI. */
function requestFields(r: HttpRequest): [HitField, string][] {
  const b = r.body;
  const body =
    !b || b.mode === "none"
      ? ""
      : b.mode === "form"
        ? rows(b.form, "=")
        : b.mode === "multipart"
          ? b.multipart.map((f) => `${f.key}=${f.kind === "file" ? "" : f.value}`).join("\n")
          : b.mode === "graphql"
            ? `${b.raw}\n${b.graphqlVariables}`
            : b.mode === "soap"
              ? b.soapEnvelope
              : b.raw;
  return [
    ["URL", r.url],
    ["Params", rows(r.queryParams, "=")],
    ["Headers", rows(r.headers, ": ")],
    ["Body", body],
    ["Pre-request script", r.preRequestScript],
    ["Post-response script", r.postResponseScript],
    ["Docs", r.description ?? ""],
  ];
}

export function searchWorkspace(
  query: string,
  data: { collections: Collection[]; envs: SavedEnvironment[]; globals: KeyValue[]; saved: SavedRequest[] },
  limit = 40,
): ContentHit[] {
  const needle = query.trim().toLowerCase();
  if (needle.length < MIN_QUERY) return [];
  const out: ContentHit[] = [];
  const full = () => out.length >= limit;

  const scanRequest = (r: HttpRequest, base: Omit<ContentHit, "field" | "snippet">) => {
    for (const [field, text] of requestFields(r)) {
      if (full()) return;
      const snip = text && snippetOf(text, needle);
      if (snip) out.push({ ...base, field, snippet: snip });
    }
  };
  const scanVars = (vars: KeyValue[] | undefined, base: Omit<ContentHit, "field" | "snippet" | "name">) => {
    for (const v of vars ?? []) {
      if (full()) return;
      // Secret values are neither searched nor shown.
      const text = v.secret ? v.key : `${v.key} = ${v.value}`;
      const snip = snippetOf(text, needle);
      if (snip) out.push({ ...base, name: v.key || "(unnamed)", field: "Variable", snippet: snip });
    }
  };

  for (const c of data.collections) {
    const walk = (items: CollectionItem[], path: string) => {
      for (const it of items) {
        if (full()) return;
        if (it.kind === "request" && it.request) {
          scanRequest(it.request, { kind: "request", name: it.name, path, method: it.request.method, collectionId: c.id, itemId: it.id });
        }
        if (it.children?.length) walk(it.children, `${path} / ${it.name}`);
      }
    };
    walk(c.items, c.name);
    scanVars(c.variables, { kind: "collection", path: `${c.name} variables`, collectionId: c.id });
  }
  for (const s of data.saved) {
    if (full()) break;
    scanRequest(s.request, { kind: "saved", name: s.name, path: "Saved", method: s.request.method, savedId: s.id });
  }
  for (const e of data.envs) {
    if (full()) break;
    scanVars(e.variables, { kind: "environment", path: e.name, envId: e.id });
  }
  if (!full()) scanVars(data.globals, { kind: "globals", path: "Globals" });
  return out;
}
