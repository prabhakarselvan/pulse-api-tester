// Postman-style URL ⇄ Params table sync, and path variables.
//
// The URL text (as typed) is the source of truth for enabled query params; the
// Params table mirrors it, and disabled rows live only in the table. Values are
// raw URL text — never decoded or re-encoded here — exactly what the backend
// sends (client.rs `build_url`), so nothing gets encoded twice. Typing in the
// URL never rewrites the URL text, so the caret never jumps.

import type { HttpRequest, KeyValue } from "./types";

export interface UrlParts {
  /** Everything before `?` (scheme, host, path). */
  base: string;
  /** The query without `?`, or null when the URL has no `?` at all. */
  query: string | null;
  /** `#fragment` including the `#`, or "". */
  hash: string;
}

export function splitUrl(url: string): UrlParts {
  let rest = url;
  let hash = "";
  const h = rest.indexOf("#");
  if (h >= 0) {
    hash = rest.slice(h);
    rest = rest.slice(0, h);
  }
  const q = rest.indexOf("?");
  if (q < 0) return { base: rest, query: null, hash };
  return { base: rest.slice(0, q), query: rest.slice(q + 1), hash };
}

/** Raw `key=value` pairs of a query string, without decoding (like Postman). */
export function parseQuery(query: string): KeyValue[] {
  return query
    .split("&")
    .filter((s) => s.length > 0)
    .map((pair) => {
      const i = pair.indexOf("=");
      return i < 0
        ? { enabled: true, key: pair, value: "" }
        : { enabled: true, key: pair.slice(0, i), value: pair.slice(i + 1) };
    });
}

// Encode only what would break the query's structure (mirrors the backend).
const encodeKey = (s: string) => s.replace(/[&#=]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodeValue = (s: string) => s.replace(/[&#]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The query string for the enabled rows; an empty value writes a bare key. */
export function composeQuery(params: KeyValue[]): string {
  return params
    .filter((p) => p.enabled && p.key !== "")
    .map((p) => (p.value === "" ? encodeKey(p.key) : `${encodeKey(p.key)}=${encodeValue(p.value)}`))
    .join("&");
}

/** Params after the URL text changed: enabled rows mirror its query, disabled
 *  rows are kept (Postman keeps unticked params out of the URL). */
export function paramsFromUrl(url: string, previous: KeyValue[]): KeyValue[] {
  const { query } = splitUrl(url);
  const parsed = query === null ? [] : parseQuery(query);
  return [...parsed, ...previous.filter((p) => !p.enabled)];
}

/** The URL after the Params table changed: its query becomes the enabled rows. */
export function urlFromParams(url: string, params: KeyValue[]): string {
  const { base, hash } = splitUrl(url);
  const q = composeQuery(params);
  return q ? `${base}?${q}${hash}` : `${base}${hash}`;
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const samePair = (a: KeyValue, b: KeyValue) => decode(a.key) === decode(b.key) && decode(a.value) === decode(b.value);

/** Bring a request saved under the older model (enabled params kept outside
 *  the URL) into the mirrored form: params the URL lacks are appended to it and
 *  the table mirrors the URL's query. An already-mirrored request comes back
 *  as the same object. */
export function normalizeUrlParams(req: HttpRequest): HttpRequest {
  const params = Array.isArray(req.queryParams) ? req.queryParams : [];
  const url = typeof req.url === "string" ? req.url : "";
  const { query } = splitUrl(url);
  const present = query === null ? [] : parseQuery(query);
  const enabled = params.filter((p) => p.enabled && p.key !== "");
  const missing = enabled.filter((p) => !present.some((q) => samePair(q, p)));
  const extraInUrl = present.filter((q) => q.key !== "" && !enabled.some((p) => samePair(q, p)));
  if (!missing.length && !extraInUrl.length) return req;
  let next = url;
  if (missing.length) {
    const parts = splitUrl(url);
    const add = composeQuery(missing);
    next = `${parts.base}?${parts.query ? `${parts.query}&${add}` : add}${parts.hash}`;
  }
  return { ...req, url: next, queryParams: paramsFromUrl(next, params) };
}

/** The path portion of a URL (no scheme/authority, query or fragment). */
function pathOf(url: string): string {
  const { base } = splitUrl(url);
  const scheme = base.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i);
  if (scheme) return base.slice(scheme[0].length);
  // No scheme (e.g. "{{baseUrl}}/users/:id" or "host:8080/x"): the first
  // segment is the host/variable, so the path starts at the first "/".
  const slash = base.indexOf("/");
  return slash < 0 ? "" : base.slice(slash);
}

/** `:name` path segments, in order, without duplicates. */
export function pathVariableNames(url: string): string[] {
  const names: string[] = [];
  for (const seg of pathOf(url).split("/")) {
    if (seg.length > 1 && seg.startsWith(":")) {
      const name = seg.slice(1);
      if (!names.includes(name)) names.push(name);
    }
  }
  return names;
}

/** Path-variable rows for the URL: one per `:name`, keeping values typed before. */
export function syncPathVariables(url: string, previous: KeyValue[] | undefined): KeyValue[] {
  const prev = Array.isArray(previous) ? previous : [];
  return pathVariableNames(url).map(
    (key) => prev.find((p) => p.key === key) ?? { enabled: true, key, value: "" },
  );
}

/** Replace `:name` path segments with their values (for display and codegen;
 *  the backend does the same on send). */
export function applyPathVariables(url: string, vars: KeyValue[] | undefined): string {
  const active = (vars ?? []).filter((v) => v.enabled && v.key);
  if (!active.length) return url;
  const { base, query, hash } = splitUrl(url);
  const scheme = base.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i);
  const head = scheme ? scheme[0] : base.indexOf("/") < 0 ? base : base.slice(0, base.indexOf("/"));
  const path = base.slice(head.length);
  const replaced = path
    .split("/")
    .map((seg) => {
      if (seg.startsWith(":")) {
        const hit = active.find((v) => v.key === seg.slice(1));
        if (hit) return hit.value;
      }
      return seg;
    })
    .join("/");
  return `${head}${replaced}${query !== null ? `?${query}` : ""}${hash}`;
}

/** The URL as it goes out: path variables applied and any enabled params the
 *  URL doesn't carry appended (same rules as the backend). */
export function fullUrl(req: HttpRequest): string {
  const norm = normalizeUrlParams(req);
  return applyPathVariables(norm.url, req.pathVariables);
}
