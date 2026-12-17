// Parse Postman exports (Collection v2.0 / v2.1 and environment files) into
// Pulse collections + environments. Tolerant of the many shapes Postman emits:
// a single collection, an array of them, or a data-dump with `collections` /
// `environments` arrays.

import type {
  Auth,
  Body,
  Collection,
  CollectionItem,
  HttpRequest,
  KeyValue,
  SavedEnvironment,
  SavedExample,
} from "./types";
import { defaultAuth, defaultBody, defaultRequest } from "./samples";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface PostmanImport {
  collections: Collection[];
  environments: SavedEnvironment[];
  /** Variables from a Postman globals export (merged into Pulse's globals). */
  globals: KeyValue[];
  requestCount: number;
}

const uid = () =>
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);

function authVal(arr: any, key: string): string {
  if (Array.isArray(arr)) {
    const hit = arr.find((e) => e && e.key === key);
    return hit ? String(hit.value ?? "") : "";
  }
  if (arr && typeof arr === "object" && key in arr) return String(arr[key] ?? "");
  return "";
}

const authBool = (arr: any, key: string) => authVal(arr, key) === "true";

/** Postman's hosted callback can't reach Pulse; use the loopback default. */
const POSTMAN_CALLBACK = /oauth\.pstmn\.io|getpostman\.com/i;

function mapAuth(a: any): Auth {
  const auth = defaultAuth();
  if (!a || !a.type || a.type === "noauth") return auth;
  switch (a.type) {
    case "bearer":
      auth.kind = "bearer";
      auth.token = authVal(a.bearer, "token");
      break;
    case "basic":
      auth.kind = "basic";
      auth.username = authVal(a.basic, "username");
      auth.password = authVal(a.basic, "password");
      break;
    case "apikey": {
      auth.kind = "apikey";
      auth.apiKeyName = authVal(a.apikey, "key");
      auth.apiKeyValue = authVal(a.apikey, "value");
      auth.apiKeyIn = authVal(a.apikey, "in") === "query" ? "query" : "header";
      break;
    }
    case "digest":
      auth.kind = "digest";
      auth.username = authVal(a.digest, "username");
      auth.password = authVal(a.digest, "password");
      break;
    case "oauth2": {
      auth.kind = "oauth2";
      const pmGrant = authVal(a.oauth2, "grant_type");
      auth.grantType =
        pmGrant === "password_credentials" || pmGrant === "password"
          ? "password"
          : pmGrant === "authorization_code_with_pkce"
            ? "authorization_code_pkce"
            : pmGrant === "implicit"
              ? "implicit"
              : pmGrant.startsWith("authorization_code")
                ? "authorization_code"
                : "client_credentials";
      auth.authUrl = authVal(a.oauth2, "authUrl");
      const cb = authVal(a.oauth2, "redirect_uri");
      if (cb && !POSTMAN_CALLBACK.test(cb)) auth.redirectUri = cb;
      if (authVal(a.oauth2, "challengeAlgorithm") === "plain") auth.codeChallengeMethod = "plain";
      auth.refreshToken = authVal(a.oauth2, "refreshToken");
      auth.tokenUrl = authVal(a.oauth2, "accessTokenUrl");
      auth.clientId = authVal(a.oauth2, "clientId");
      auth.clientSecret = authVal(a.oauth2, "clientSecret");
      auth.scope = authVal(a.oauth2, "scope");
      auth.audience = authVal(a.oauth2, "audience");
      auth.username = authVal(a.oauth2, "username");
      auth.password = authVal(a.oauth2, "password");
      // Postman "header" means HTTP Basic; "body" means form fields.
      auth.clientAuth =
        authVal(a.oauth2, "client_authentication") === "header" ? "basic" : "body";
      // Carry any already-fetched token so the request works immediately.
      auth.accessToken = authVal(a.oauth2, "accessToken");
      const prefix = authVal(a.oauth2, "headerPrefix");
      if (prefix) auth.tokenPrefix = prefix;
      break;
    }
    case "awsv4": {
      auth.kind = "awsv4";
      auth.awsAccessKey = authVal(a.awsv4, "accessKey");
      auth.awsSecretKey = authVal(a.awsv4, "secretKey");
      auth.awsRegion = authVal(a.awsv4, "region");
      auth.awsService = authVal(a.awsv4, "service");
      auth.awsSessionToken = authVal(a.awsv4, "sessionToken");
      if (authBool(a.awsv4, "addAuthDataToQuery")) auth.awsAddTo = "query";
      break;
    }
    case "jwt": {
      auth.kind = "jwt";
      const alg = authVal(a.jwt, "algorithm") || "HS256";
      auth.jwt = {
        algorithm: alg,
        secret: alg.startsWith("HS") ? authVal(a.jwt, "secret") : authVal(a.jwt, "privateKey"),
        secretBase64: authBool(a.jwt, "isSecretBase64Encoded"),
        payload: authVal(a.jwt, "payload"),
        headers: authVal(a.jwt, "header"),
        addTo: authVal(a.jwt, "addTokenTo") === "queryParam" ? "query" : "header",
        headerPrefix: authVal(a.jwt, "headerPrefix"),
        queryParam: authVal(a.jwt, "queryParamKey"),
      };
      break;
    }
    case "oauth1":
      auth.kind = "oauth1";
      auth.oauth1 = {
        consumerKey: authVal(a.oauth1, "consumerKey"),
        consumerSecret: authVal(a.oauth1, "consumerSecret"),
        token: authVal(a.oauth1, "token"),
        tokenSecret: authVal(a.oauth1, "tokenSecret"),
        signatureMethod: authVal(a.oauth1, "signatureMethod") || "HMAC-SHA1",
        privateKey: authVal(a.oauth1, "privateKey"),
        realm: authVal(a.oauth1, "realm"),
        callback: authVal(a.oauth1, "callback"),
        verifier: authVal(a.oauth1, "verifier"),
        // Postman defaults to the header; only an explicit false moves it.
        addTo: authVal(a.oauth1, "addParamsToHeader") === "false" ? "query" : "header",
        includeBodyHash: authBool(a.oauth1, "includeBodyHash"),
      };
      break;
    case "hawk":
      auth.kind = "hawk";
      auth.hawk = {
        id: authVal(a.hawk, "authId"),
        key: authVal(a.hawk, "authKey"),
        algorithm: authVal(a.hawk, "algorithm") === "sha1" ? "sha1" : "sha256",
        ext: authVal(a.hawk, "extraData"),
        includePayloadHash: authBool(a.hawk, "includePayloadHash"),
      };
      break;
    case "edgegrid":
      auth.kind = "edgegrid";
      auth.edgegrid = {
        accessToken: authVal(a.edgegrid, "accessToken"),
        clientToken: authVal(a.edgegrid, "clientToken"),
        clientSecret: authVal(a.edgegrid, "clientSecret"),
        headersToSign: authVal(a.edgegrid, "headersToSign"),
      };
      break;
    case "asap": {
      auth.kind = "asap";
      const exp = Number(authVal(a.asap, "expiry"));
      auth.asap = {
        algorithm: authVal(a.asap, "alg") || "RS256",
        issuer: authVal(a.asap, "issuer"),
        subject: authVal(a.asap, "subject"),
        audience: authVal(a.asap, "audience"),
        keyId: authVal(a.asap, "kid"),
        privateKey: authVal(a.asap, "privateKey"),
        expirySecs: Number.isFinite(exp) && exp > 0 ? Math.min(3600, exp) : 0,
        claims: authVal(a.asap, "claims"),
      };
      break;
    }
    default:
      // ntlm and other types aren't represented — leave "none".
      break;
  }
  return auth;
}

function parseQueryString(qs: string): KeyValue[] {
  return qs
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf("=");
      const k = i >= 0 ? pair.slice(0, i) : pair;
      const v = i >= 0 ? pair.slice(i + 1) : "";
      return { enabled: true, key: decodeSafe(k), value: decodeSafe(v) };
    });
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
}

function mapUrl(url: any): { base: string; query: KeyValue[] } {
  let raw = typeof url === "string" ? url : (url?.raw ?? "");

  // `raw` is optional in v2.1 — many generators emit only structured parts.
  if (!raw && url && typeof url === "object") {
    const protocol = url.protocol ? `${url.protocol}://` : "";
    const host = Array.isArray(url.host) ? url.host.join(".") : String(url.host ?? "");
    const port = url.port ? `:${url.port}` : "";
    const pathParts = Array.isArray(url.path)
      ? url.path.map((p: any) => (p && typeof p === "object" ? String(p.value ?? "") : String(p)))
      : url.path
        ? [String(url.path)]
        : [];
    const path = pathParts.join("/").replace(/^\/+/, "");
    raw = `${protocol}${host}${port}${path ? "/" + path : ""}`;
  }

  const qIndex = raw.indexOf("?");
  const base = qIndex >= 0 ? raw.slice(0, qIndex) : raw;

  let query: KeyValue[] = [];
  if (url && typeof url === "object" && Array.isArray(url.query) && url.query.length) {
    query = url.query
      .filter((q: any) => q && q.key)
      .map((q: any) => withDesc({ enabled: q.disabled !== true, key: String(q.key), value: String(q.value ?? "") }, q));
  } else if (qIndex >= 0) {
    query = parseQueryString(raw.slice(qIndex + 1));
  }
  return { base, query };
}

/** Keep a Postman row's description (string or { content }). */
function withDesc(kv: KeyValue, src: any): KeyValue {
  const d = description(src?.description);
  return d ? { ...kv, description: d } : kv;
}

function mapHeaders(header: any): KeyValue[] {
  if (!Array.isArray(header)) return [];
  return header
    .filter((h) => h && h.key)
    .map((h) => withDesc({ enabled: h.disabled !== true, key: String(h.key), value: String(h.value ?? "") }, h));
}

function mapBody(body: any): Body {
  const b = defaultBody();
  if (!body || !body.mode) return b;
  switch (body.mode) {
    case "raw": {
      const lang = body.options?.raw?.language;
      b.mode = lang === "json" || lang === "xml" || lang === "html" || lang === "javascript" ? lang : "text";
      b.raw = String(body.raw ?? "");
      break;
    }
    case "urlencoded":
      b.mode = "form";
      b.form = (body.urlencoded ?? [])
        .filter((d: any) => d && d.key)
        .map((d: any) => withDesc({ enabled: d.disabled !== true, key: String(d.key), value: String(d.value ?? "") }, d));
      break;
    case "formdata":
      b.mode = "multipart";
      b.multipart = (body.formdata ?? [])
        .filter((d: any) => d && d.key)
        .map((d: any) => ({
          enabled: d.disabled !== true,
          key: String(d.key),
          kind: d.type === "file" ? "file" : "text",
          // SECURITY: never import a local file PATH from an untrusted collection
          // — the backend would read that file and send it. Blank it so the user
          // must explicitly re-attach a file via the picker.
          value: d.type === "file" ? "" : String(d.value ?? ""),
          ...(typeof d.contentType === "string" && d.contentType.trim() ? { contentType: d.contentType.trim() } : {}),
          ...(description(d.description) ? { description: description(d.description) } : {}),
        }));
      break;
    case "graphql":
      b.mode = "graphql";
      b.raw = String(body.graphql?.query ?? "");
      b.graphqlVariables =
        typeof body.graphql?.variables === "string"
          ? body.graphql.variables
          : JSON.stringify(body.graphql?.variables ?? {}, null, 2);
      break;
    case "file":
      b.mode = "binary";
      // SECURITY: do not import a local file path from an untrusted collection
      // (the backend would read and upload that file). User must re-attach.
      b.binaryPath = "";
      break;
    default:
      break;
  }
  return b;
}

/** Postman descriptions are a string or `{ content, type }`. */
function description(d: any): string {
  if (typeof d === "string") return d;
  if (d && typeof d === "object" && typeof d.content === "string") return d.content;
  return "";
}

function mapRequest(pReq: any): HttpRequest {
  const req = defaultRequest();
  // Postman's default is "inherit auth from parent" — a request only overrides
  // when it carries its own `auth` block.
  req.auth = { ...req.auth, kind: "inherit" };
  if (typeof pReq === "string") {
    req.url = pReq;
    return req;
  }
  req.method = String(pReq.method ?? "GET").toUpperCase();
  const { base, query } = mapUrl(pReq.url);
  req.url = base;
  req.queryParams = query;
  // Path variables (`:id` segments) carry their values in url.variable.
  if (pReq.url && typeof pReq.url === "object" && Array.isArray(pReq.url.variable)) {
    req.pathVariables = pReq.url.variable
      .filter((v: any) => v && v.key)
      .map((v: any) => ({ enabled: v.disabled !== true, key: String(v.key), value: String(v.value ?? "") }));
  }
  req.headers = mapHeaders(pReq.header);
  req.body = mapBody(pReq.body);
  req.description = description(pReq.description);
  if (pReq.auth) req.auth = mapAuth(pReq.auth);
  return req;
}

/** Collection variables use `disabled` (not `enabled`); keep secret types and notes. */
function mapVariables(list: any): KeyValue[] {
  if (!Array.isArray(list)) return [];
  return mapVarValues(list.map((v: any) => (v && typeof v === "object" ? { ...v, enabled: v.disabled !== true && v.enabled !== false } : v)));
}

/** Join a Postman event's script lines (prerequest / test). */
function scriptFromEvents(events: any, listen: string): string {
  if (!Array.isArray(events)) return "";
  const ev = events.find((e) => e && e.listen === listen && e.disabled !== true);
  const exec = ev?.script?.exec;
  if (Array.isArray(exec)) return exec.join("\n");
  if (typeof exec === "string") return exec;
  return "";
}

/** Postman's per-request settings (protocolProfileBehavior) → Pulse's. */
function applyProtocolBehavior(req: HttpRequest, p: any) {
  if (!p || typeof p !== "object") return;
  if (typeof p.followRedirects === "boolean") req.followRedirects = p.followRedirects;
  if (Number.isFinite(p.maxRedirects)) req.maxRedirects = Math.max(0, Math.min(50, Math.round(p.maxRedirects)));
  if (p.followOriginalHttpMethod === true) req.followOriginalMethod = true;
  if (p.followAuthorizationHeader === true) req.followAuthHeader = true;
  if (typeof p.strictSSL === "boolean") req.verifyTls = p.strictSSL;
  if (p.disableCookies === true) req.disableCookieJar = true;
  if (p.protocolVersion === "http1") req.httpVersion = "http1";
  if (p.disabledSystemHeaders && typeof p.disabledSystemHeaders === "object") {
    const off = Object.entries(p.disabledSystemHeaders)
      .filter(([, v]) => v === true)
      .map(([k]) => k.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("-"));
    if (off.length) req.disabledAutoHeaders = off;
  }
}

const PREVIEW_TYPES: Record<string, string> = {
  json: "application/json",
  xml: "application/xml",
  html: "text/html",
  text: "text/plain",
  javascript: "application/javascript",
};

/** Postman saved responses ("examples") → Pulse examples. */
function mapExamples(responses: any, request: HttpRequest): SavedExample[] {
  if (!Array.isArray(responses)) return [];
  return responses
    .filter((r) => r && typeof r === "object")
    .map((r) => {
      const headers = Array.isArray(r.header) ? mapHeaders(r.header) : [];
      const ct = headers.find((h) => h.key.toLowerCase() === "content-type")?.value;
      const original = r.originalRequest ? mapRequest(r.originalRequest) : request;
      return {
        id: uid(),
        name: String(r.name || `${r.code ?? ""} ${r.status ?? ""}`.trim() || "Example"),
        request: original,
        status: Number.isFinite(r.code) ? r.code : 0,
        statusText: String(r.status ?? ""),
        headers,
        body: typeof r.body === "string" ? r.body : r.body == null ? "" : JSON.stringify(r.body),
        contentType: ct ?? PREVIEW_TYPES[String(r._postman_previewlanguage ?? "")] ?? null,
        savedAt: Date.now(),
      };
    });
}

function mapItems(items: any[]): CollectionItem[] {
  if (!Array.isArray(items)) return [];
  const out: CollectionItem[] = [];
  for (const it of items) {
    if (!it) continue;
    if (Array.isArray(it.item)) {
      // Folder (carries its own auth only when Postman set one).
      const folder: CollectionItem = {
        id: uid(),
        name: String(it.name ?? "Folder"),
        kind: "folder",
        children: mapItems(it.item),
        description: description(it.description),
        preRequestScript: scriptFromEvents(it.event, "prerequest"),
        postResponseScript: scriptFromEvents(it.event, "test"),
      };
      if (it.auth) folder.auth = mapAuth(it.auth);
      out.push(folder);
    } else if (it.request) {
      const request = mapRequest(it.request);
      request.preRequestScript = scriptFromEvents(it.event, "prerequest");
      request.postResponseScript = scriptFromEvents(it.event, "test");
      applyProtocolBehavior(request, it.protocolProfileBehavior);
      const examples = mapExamples(it.response, request);
      out.push({
        id: uid(),
        name: String(it.name ?? "Request"),
        kind: "request",
        request,
        children: [],
        ...(examples.length ? { examples } : {}),
      });
    }
  }
  return out;
}

function countRequests(items: CollectionItem[]): number {
  let n = 0;
  for (const it of items) {
    if (it.kind === "request") n++;
    else n += countRequests(it.children ?? []);
  }
  return n;
}

function isCollection(obj: any): boolean {
  return obj && typeof obj === "object" && Array.isArray(obj.item);
}

function isEnvironment(obj: any): boolean {
  return (
    obj &&
    typeof obj === "object" &&
    Array.isArray(obj.values) &&
    (obj._postman_variable_scope === "environment" || typeof obj.name === "string")
  );
}

/** Postman variable rows → Pulse rows, keeping the "secret" type. */
function mapVarValues(values: any): KeyValue[] {
  return (Array.isArray(values) ? values : [])
    .filter((v: any) => v && v.key)
    .map((v: any) => ({
      enabled: v.enabled !== false,
      key: String(v.key),
      value: v.value == null ? "" : typeof v.value === "object" ? JSON.stringify(v.value) : String(v.value),
      ...(v.type === "secret" ? { secret: true } : {}),
      ...(typeof v.description === "string" && v.description ? { description: v.description } : {}),
    }));
}

function mapEnvironment(obj: any): SavedEnvironment {
  return {
    id: "",
    name: String(obj.name ?? "Imported environment"),
    variables: mapVarValues(obj.values),
    createdAt: 0,
    updatedAt: 0,
  };
}

function mapCollection(obj: any): Collection {
  const items = mapItems(obj.item);
  const col: Collection = {
    id: "",
    name: String(obj.info?.name ?? obj.name ?? "Imported collection"),
    items,
    createdAt: 0,
    updatedAt: 0,
    // Collection variables, scripts and docs, as in Postman.
    variables: mapVariables(obj.variable),
    description: description(obj.info?.description ?? obj.description),
    preRequestScript: scriptFromEvents(obj.event, "prerequest"),
    postResponseScript: scriptFromEvents(obj.event, "test"),
  };
  // Collection-level auth (so requests set to inherit resolve to it).
  if (obj.auth) col.auth = mapAuth(obj.auth);
  return col;
}

/** Parse one Postman export file's JSON text. Throws on invalid JSON. */
export function parsePostman(jsonText: string): PostmanImport {
  const data = JSON.parse(jsonText);
  const collections: Collection[] = [];
  const environments: SavedEnvironment[] = [];
  const globals: KeyValue[] = [];

  const roots: any[] = Array.isArray(data) ? data : [data];

  for (const root of roots) {
    if (!root || typeof root !== "object") continue;
    // Data-dump shape: { collections: [...], environments: [...] }
    if (Array.isArray(root.collections)) {
      for (const c of root.collections) if (isCollection(c)) collections.push(mapCollection(c));
    }
    if (Array.isArray(root.environments)) {
      for (const e of root.environments) if (isEnvironment(e)) environments.push(mapEnvironment(e));
    }
    if (Array.isArray(root.globals)) globals.push(...mapVarValues(root.globals));
    if (root._postman_variable_scope === "globals" && Array.isArray(root.values)) {
      globals.push(...mapVarValues(root.values));
    } else if (isCollection(root)) {
      // Collection variables stay on the collection (pm.collectionVariables),
      // resolving for its requests without picking an environment.
      collections.push(mapCollection(root));
    } else if (isEnvironment(root)) {
      environments.push(mapEnvironment(root));
    }
  }

  const requestCount = collections.reduce((n, c) => n + countRequests(c.items), 0);
  return { collections, environments, globals, requestCount };
}
