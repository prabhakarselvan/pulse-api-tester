/* eslint-disable @typescript-eslint/no-explicit-any */
// Importers for HAR files (browser network exports) and Insomnia v4 exports.

import type { Auth, Body, Collection, CollectionItem, HttpRequest, KeyValue, MultipartField, SavedEnvironment } from "./types";
import { defaultAuth, defaultBody, defaultRequest } from "./samples";
import { paramsFromUrl } from "./urlParams";

const uid = () =>
  typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2);

const str = (v: unknown) => (v == null ? "" : typeof v === "string" ? v : JSON.stringify(v));

export function looksLikeHar(data: any): boolean {
  return !!data && typeof data === "object" && Array.isArray(data.log?.entries);
}
export function looksLikeInsomnia(data: any): boolean {
  return !!data && typeof data === "object" && data._type === "export" && Array.isArray(data.resources);
}

/** Body from a MIME type plus text / form params (shared by HAR and Insomnia). */
function bodyFrom(mime: string, text: string, params: { name: string; value?: string; fileName?: string; type?: string; disabled?: boolean }[] | undefined): Body {
  const b = defaultBody();
  const m = (mime || "").toLowerCase();
  if (m.includes("x-www-form-urlencoded")) {
    b.mode = "form";
    b.form = params?.length
      ? params.map((p) => ({ enabled: !p.disabled, key: p.name, value: str(p.value) }))
      : [...new URLSearchParams(text)].map(([key, value]) => ({ enabled: true, key, value }));
  } else if (m.includes("multipart/form-data")) {
    b.mode = "multipart";
    b.multipart = (params ?? []).map(
      (p): MultipartField => ({
        enabled: !p.disabled,
        key: p.name,
        // Never carry a file path from an imported file; the user re-attaches it.
        kind: p.type === "file" || p.fileName ? "file" : "text",
        value: p.type === "file" || p.fileName ? "" : str(p.value),
      }),
    );
  } else if (m.includes("graphql")) {
    b.mode = "graphql";
    try {
      const g = JSON.parse(text);
      b.raw = str(g.query);
      b.graphqlVariables = g.variables ? JSON.stringify(g.variables, null, 2) : "";
    } catch {
      b.raw = text;
    }
  } else if (m.includes("json")) {
    b.mode = "json";
    b.raw = text;
  } else if (m.includes("xml")) {
    b.mode = "xml";
    b.raw = text;
  } else if (m.includes("html")) {
    b.mode = "html";
    b.raw = text;
  } else if (text) {
    b.mode = "text";
    b.raw = text;
  }
  return b;
}

/** URL text keeps enabled params (Pulse's model); the table mirrors them. */
function withQuery(req: HttpRequest, url: string, extra: KeyValue[] = []) {
  const enabledExtra = extra.filter((q) => q.enabled && q.key);
  let full = url;
  if (enabledExtra.length) {
    const qs = enabledExtra.map((q) => `${encodeURIComponent(q.key)}=${encodeURIComponent(q.value)}`).join("&");
    full += (url.includes("?") ? "&" : "?") + qs;
  }
  req.url = full;
  req.queryParams = [...paramsFromUrl(full, []), ...extra.filter((q) => !q.enabled)];
}

// ---------------------------------------------------------------- HAR --

const SKIP_HEADERS = new Set(["content-length", "host", "connection", "accept-encoding"]);

function harRequest(e: any): { name: string; host: string; request: HttpRequest } | null {
  const r = e?.request;
  if (!r || typeof r.url !== "string" || !/^https?:\/\//i.test(r.url)) return null;
  const req = defaultRequest();
  req.method = String(r.method || "GET").toUpperCase();
  withQuery(req, r.url);
  req.headers = (Array.isArray(r.headers) ? r.headers : [])
    .filter((h: any) => h?.name && !String(h.name).startsWith(":") && !SKIP_HEADERS.has(String(h.name).toLowerCase()))
    .map((h: any): KeyValue => {
      const cookie = String(h.name).toLowerCase() === "cookie";
      // Browser session cookies come along disabled, so they aren't replayed by accident.
      return { enabled: !cookie, key: String(h.name), value: str(h.value), ...(cookie ? { description: "From the HAR (disabled)" } : {}) };
    });
  if (r.postData) req.body = bodyFrom(str(r.postData.mimeType), str(r.postData.text), r.postData.params);
  let host = "";
  let path = r.url;
  try {
    const u = new URL(r.url);
    host = u.host;
    path = u.pathname + (u.search.length > 40 ? u.search.slice(0, 40) + "…" : u.search);
  } catch {
    /* keep the raw URL */
  }
  return { name: `${req.method} ${path}`, host, request: req };
}

export function parseHar(text: string): { collection: Collection; requestCount: number } {
  const data = JSON.parse(text);
  if (!looksLikeHar(data)) throw new Error("Not a HAR file (no log.entries).");
  let entries: any[] = data.log.entries;
  // Browser HARs tag each entry; keep the API calls, not images/scripts/styles.
  if (entries.some((e) => typeof e?._resourceType === "string")) {
    entries = entries.filter((e) => ["xhr", "fetch"].includes(String(e._resourceType).toLowerCase()));
  }
  const reqs = entries.map(harRequest).filter(Boolean) as { name: string; host: string; request: HttpRequest }[];
  const item = (x: { name: string; request: HttpRequest }): CollectionItem => ({ id: uid(), name: x.name, kind: "request", request: x.request, children: [] });
  const hosts = [...new Set(reqs.map((r) => r.host))];
  const items: CollectionItem[] =
    hosts.length > 1
      ? hosts.map((h) => ({ id: uid(), name: h || "Other", kind: "folder", children: reqs.filter((r) => r.host === h).map(item) }))
      : reqs.map(item);
  const page = data.log.pages?.[0]?.title;
  return {
    collection: {
      id: "",
      name: `HAR import${page ? ` · ${String(page).slice(0, 60)}` : ""}`,
      items,
      createdAt: 0,
      updatedAt: 0,
      description: `Imported from a HAR file (${reqs.length} request${reqs.length === 1 ? "" : "s"}).`,
    },
    requestCount: reqs.length,
  };
}

// ------------------------------------------------------------ Insomnia --

/** Insomnia's `{{ _.name }}` / `{{ name }}` → Pulse's `{{name}}`. */
export function fromInsomniaTemplate(s: string): string {
  return String(s ?? "").replace(/\{\{\s*(?:_\.)?([\w$.-]+)\s*\}\}/g, "{{$1}}");
}

/** Nested environment JSON → flat `a.b` variables. */
function flattenData(data: any, prefix = "", out: KeyValue[] = []): KeyValue[] {
  if (!data || typeof data !== "object") return out;
  for (const [k, v] of Object.entries(data)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flattenData(v, key, out);
    else out.push({ enabled: true, key, value: fromInsomniaTemplate(str(v)) });
  }
  return out;
}

function insomniaAuth(a: any): Auth {
  const auth = defaultAuth();
  if (!a || !a.type || a.disabled) return { ...auth, kind: "inherit" };
  const t = fromInsomniaTemplate;
  switch (a.type) {
    case "bearer":
      auth.kind = "bearer";
      auth.token = t(a.token);
      if (a.prefix) auth.tokenPrefix = String(a.prefix);
      break;
    case "basic":
      auth.kind = "basic";
      auth.username = t(a.username);
      auth.password = t(a.password);
      break;
    case "digest":
      auth.kind = "digest";
      auth.username = t(a.username);
      auth.password = t(a.password);
      break;
    case "apikey":
      auth.kind = "apikey";
      auth.apiKeyName = t(a.key);
      auth.apiKeyValue = t(a.value);
      auth.apiKeyIn = a.addTo === "queryParams" ? "query" : "header";
      break;
    case "oauth2":
      auth.kind = "oauth2";
      auth.grantType = a.grantType === "password" ? "password" : a.grantType === "authorization_code" ? "authorization_code" : "client_credentials";
      auth.tokenUrl = t(a.accessTokenUrl);
      auth.clientId = t(a.clientId);
      auth.clientSecret = t(a.clientSecret);
      auth.scope = t(a.scope);
      auth.audience = t(a.audience);
      auth.username = t(a.username);
      auth.password = t(a.password);
      break;
    case "none":
      auth.kind = "none";
      break;
    default:
      return { ...auth, kind: "inherit" };
  }
  return auth;
}

function insomniaRequest(r: any): HttpRequest {
  const req = defaultRequest();
  const t = fromInsomniaTemplate;
  req.method = String(r.method || "GET").toUpperCase();
  const params: KeyValue[] = (Array.isArray(r.parameters) ? r.parameters : [])
    .filter((p: any) => p?.name)
    .map((p: any) => ({ enabled: !p.disabled, key: t(p.name), value: t(p.value) }));
  withQuery(req, t(r.url), params);
  req.headers = (Array.isArray(r.headers) ? r.headers : [])
    .filter((h: any) => h?.name)
    .map((h: any) => ({ enabled: !h.disabled, key: t(h.name), value: t(h.value) }));
  const body = r.body ?? {};
  req.body = bodyFrom(
    str(body.mimeType),
    t(str(body.text)),
    Array.isArray(body.params)
      ? body.params.map((p: any) => ({ name: t(p.name), value: t(p.value), fileName: p.fileName, type: p.type, disabled: p.disabled }))
      : undefined,
  );
  req.auth = insomniaAuth(r.authentication);
  if (typeof r.description === "string") req.description = r.description;
  return req;
}

export function parseInsomnia(text: string): { collections: Collection[]; environments: SavedEnvironment[]; requestCount: number } {
  const data = JSON.parse(text);
  if (!looksLikeInsomnia(data)) throw new Error("Not an Insomnia export.");
  const res: any[] = data.resources;
  const children = (parentId: string) => res.filter((r) => r.parentId === parentId);
  let requestCount = 0;
  const build = (parentId: string): CollectionItem[] =>
    children(parentId)
      .filter((r) => r._type === "request" || r._type === "request_group")
      .sort((a, b) => (a.metaSortKey ?? 0) - (b.metaSortKey ?? 0))
      .map((r): CollectionItem => {
        if (r._type === "request_group") {
          return {
            id: uid(),
            name: str(r.name) || "Folder",
            kind: "folder",
            children: build(r._id),
            ...(r.description ? { description: str(r.description) } : {}),
            ...(r.authentication?.type ? { auth: insomniaAuth(r.authentication) } : {}),
          };
        }
        requestCount++;
        return { id: uid(), name: str(r.name) || "Request", kind: "request", request: insomniaRequest(r), children: [] };
      });

  const collections: Collection[] = [];
  const environments: SavedEnvironment[] = [];
  for (const ws of res.filter((r) => r._type === "workspace")) {
    const base = res.find((r) => r._type === "environment" && r.parentId === ws._id);
    collections.push({
      id: "",
      name: str(ws.name) || "Insomnia workspace",
      items: build(ws._id),
      createdAt: 0,
      updatedAt: 0,
      ...(ws.description ? { description: str(ws.description) } : {}),
      // The base environment applies everywhere: collection variables.
      ...(base ? { variables: flattenData(base.data) } : {}),
    });
    if (base) {
      for (const env of res.filter((r) => r._type === "environment" && r.parentId === base._id)) {
        environments.push({
          id: "",
          name: `${str(ws.name)} · ${str(env.name)}`,
          variables: flattenData(env.data),
          createdAt: 0,
          updatedAt: 0,
        });
      }
    }
  }
  return { collections, environments, requestCount };
}
