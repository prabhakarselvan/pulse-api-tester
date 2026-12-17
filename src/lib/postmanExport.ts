// Export Pulse environments and globals as Postman files, so they open in
// Postman (and re-import into Pulse) unchanged.

import type { Auth, Body, Collection, CollectionItem, HttpRequest, KeyValue, SavedEnvironment, SavedExample } from "./types";
import { splitUrl } from "./urlParams";

const uid = () =>
  typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2);

function values(vars: KeyValue[]) {
  return vars
    .filter((v) => v.key)
    .map((v) => ({
      key: v.key,
      value: v.value,
      type: v.secret ? "secret" : "default",
      enabled: v.enabled,
      ...(v.description ? { description: v.description } : {}),
    }));
}

export function environmentToPostman(env: SavedEnvironment): string {
  return JSON.stringify(
    {
      id: uid(),
      name: env.name,
      values: values(env.variables),
      _postman_variable_scope: "environment",
      _postman_exported_at: new Date().toISOString(),
      _postman_exported_using: "Pulse",
    },
    null,
    2,
  );
}

export function globalsToPostman(globals: KeyValue[]): string {
  return JSON.stringify(
    {
      id: uid(),
      name: "Globals",
      values: values(globals),
      _postman_variable_scope: "globals",
      _postman_exported_at: new Date().toISOString(),
      _postman_exported_using: "Pulse",
    },
    null,
    2,
  );
}

/** A filesystem-safe file name stem. */
export function fileStem(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, " ").trim() || "export";
}

// ---------------------------------------------------------------------------
// Collections (Postman Collection v2.1) and a full backup (data dump).


const SCHEMA = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";

const rows = (list: KeyValue[] | undefined) =>
  (list ?? [])
    .filter((v) => v.key || v.value)
    .map((v) => ({
      key: v.key,
      value: v.value,
      ...(v.enabled ? {} : { disabled: true }),
      ...(v.description ? { description: v.description } : {}),
    }));

const kvPairs = (o: Record<string, string>) =>
  Object.entries(o).map(([key, value]) => ({ key, value, type: "string" }));

/** Pulse auth → a Postman auth block (undefined = inherit from the parent). */
export function authToPostman(a: Auth | undefined): object | undefined {
  if (!a || a.kind === "inherit") return undefined;
  switch (a.kind) {
    case "none":
      return { type: "noauth" };
    case "bearer":
      return { type: "bearer", bearer: kvPairs({ token: a.token }) };
    case "basic":
      return { type: "basic", basic: kvPairs({ username: a.username, password: a.password }) };
    case "digest":
      return { type: "digest", digest: kvPairs({ username: a.username, password: a.password }) };
    case "apikey":
      return { type: "apikey", apikey: kvPairs({ key: a.apiKeyName, value: a.apiKeyValue, in: a.apiKeyIn }) };
    case "oauth2":
      return {
        type: "oauth2",
        oauth2: kvPairs({
          grant_type: a.grantType === "password" ? "password_credentials" : a.grantType === "authorization_code" ? "authorization_code" : "client_credentials",
          accessTokenUrl: a.tokenUrl,
          clientId: a.clientId,
          clientSecret: a.clientSecret,
          scope: a.scope,
          audience: a.audience ?? "",
          username: a.username,
          password: a.password,
          client_authentication: a.clientAuth === "basic" ? "header" : "body",
          accessToken: a.accessToken,
          headerPrefix: a.tokenPrefix,
          addTokenTo: "header",
        }),
      };
    case "awsv4":
      return {
        type: "awsv4",
        awsv4: kvPairs({
          accessKey: a.awsAccessKey ?? "",
          secretKey: a.awsSecretKey ?? "",
          region: a.awsRegion ?? "",
          service: a.awsService ?? "",
          sessionToken: a.awsSessionToken ?? "",
        }),
      };
    default:
      return undefined;
  }
}

function events(pre?: string, post?: string) {
  const out: object[] = [];
  if (pre?.trim()) out.push({ listen: "prerequest", script: { type: "text/javascript", exec: pre.split("\n") } });
  if (post?.trim()) out.push({ listen: "test", script: { type: "text/javascript", exec: post.split("\n") } });
  return out.length ? out : undefined;
}

function urlToPostman(req: HttpRequest) {
  const raw = req.url;
  const { base } = splitUrl(raw);
  let rest = base;
  let protocol: string | undefined;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(base);
  if (scheme) {
    protocol = scheme[1];
    rest = base.slice(scheme[0].length);
  }
  const slash = rest.indexOf("/");
  const hostPort = slash >= 0 ? rest.slice(0, slash) : rest;
  const path = slash >= 0 ? rest.slice(slash + 1) : "";
  const pm = /^(.*):(\d+)$/.exec(hostPort);
  const host = pm ? pm[1] : hostPort;
  return {
    raw,
    ...(protocol ? { protocol } : {}),
    host: host ? host.split(".") : [],
    ...(pm ? { port: pm[2] } : {}),
    path: path ? path.split("/") : [],
    ...(req.queryParams.length ? { query: rows(req.queryParams) } : {}),
    ...((req.pathVariables ?? []).length ? { variable: rows(req.pathVariables) } : {}),
  };
}

const RAW_LANG: Record<string, string> = { json: "json", text: "text", xml: "xml", html: "html", javascript: "javascript" };

function bodyToPostman(b: Body): object | undefined {
  switch (b.mode) {
    case "json":
    case "text":
    case "xml":
    case "html":
    case "javascript":
      return { mode: "raw", raw: b.raw, options: { raw: { language: RAW_LANG[b.mode] } } };
    case "form":
      return { mode: "urlencoded", urlencoded: rows(b.form) };
    case "multipart":
      return {
        mode: "formdata",
        formdata: b.multipart
          .filter((f) => f.key)
          .map((f) => ({
            key: f.key,
            ...(f.kind === "file" ? { type: "file", src: f.value } : { type: "text", value: f.value }),
            ...(f.enabled ? {} : { disabled: true }),
            ...(f.contentType ? { contentType: f.contentType } : {}),
            ...(f.description ? { description: f.description } : {}),
          })),
      };
    case "binary":
      return b.binaryPath ? { mode: "file", file: { src: b.binaryPath } } : undefined;
    case "graphql":
      return { mode: "graphql", graphql: { query: b.raw, variables: b.graphqlVariables } };
    case "soap":
      return { mode: "raw", raw: b.soapEnvelope, options: { raw: { language: "xml" } } };
    default:
      return undefined;
  }
}

/** SOAP is a Pulse body type; Postman gets plain XML plus the headers it implies. */
function soapHeaders(req: HttpRequest) {
  if (req.body.mode !== "soap") return [];
  const has = (n: string) => req.headers.some((h) => h.enabled && h.key.toLowerCase() === n);
  const out: KeyValue[] = [];
  if (!has("content-type")) {
    const action = req.body.soapAction.trim();
    out.push({
      enabled: true,
      key: "Content-Type",
      value:
        req.body.soapVersion === "1.2"
          ? `application/soap+xml; charset=utf-8${action ? `; action="${action}"` : ""}`
          : "text/xml; charset=utf-8",
    });
  }
  if (req.body.soapVersion !== "1.2" && !has("soapaction")) out.push({ enabled: true, key: "SOAPAction", value: `"${req.body.soapAction.trim()}"` });
  return out;
}

function behavior(req: HttpRequest) {
  const b: Record<string, unknown> = {};
  if (!req.followRedirects) b.followRedirects = false;
  if (req.maxRedirects !== undefined && req.maxRedirects !== 10) b.maxRedirects = req.maxRedirects;
  if (req.followOriginalMethod) b.followOriginalHttpMethod = true;
  if (req.followAuthHeader) b.followAuthorizationHeader = true;
  if (!req.verifyTls) b.strictSSL = false;
  if (req.disableCookieJar) b.disableCookies = true;
  if (req.httpVersion === "http1") b.protocolVersion = "http1";
  if (req.disabledAutoHeaders?.length) {
    b.disabledSystemHeaders = Object.fromEntries(req.disabledAutoHeaders.map((h) => [h.toLowerCase(), true]));
  }
  return Object.keys(b).length ? b : undefined;
}

export function requestToPostman(req: HttpRequest) {
  const body = bodyToPostman(req.body);
  const auth = authToPostman(req.auth);
  return {
    method: req.method,
    header: rows([...req.headers, ...soapHeaders(req)]),
    url: urlToPostman(req),
    ...(body ? { body } : {}),
    ...(auth ? { auth } : {}),
    ...(req.description ? { description: req.description } : {}),
  };
}

const PREVIEW: [RegExp, string][] = [
  [/json/, "json"],
  [/html/, "html"],
  [/xml/, "xml"],
  [/javascript/, "javascript"],
];

function exampleToPostman(ex: SavedExample) {
  const lang = PREVIEW.find(([re]) => re.test(ex.contentType ?? ""))?.[1] ?? "text";
  return {
    name: ex.name,
    originalRequest: requestToPostman(ex.request),
    status: ex.statusText,
    code: ex.status,
    _postman_previewlanguage: lang,
    header: ex.headers.map((h) => ({ key: h.key, value: h.value })),
    cookie: [],
    body: ex.body,
  };
}

function itemToPostman(it: CollectionItem): object {
  if (it.kind === "folder") {
    const auth = authToPostman(it.auth);
    return {
      name: it.name,
      item: (it.children ?? []).map(itemToPostman),
      ...(it.description ? { description: it.description } : {}),
      ...(auth ? { auth } : {}),
      ...(events(it.preRequestScript, it.postResponseScript) ? { event: events(it.preRequestScript, it.postResponseScript) } : {}),
    };
  }
  const req = it.request!;
  const ev = events(req.preRequestScript, req.postResponseScript);
  const pb = behavior(req);
  return {
    name: it.name,
    ...(ev ? { event: ev } : {}),
    ...(pb ? { protocolProfileBehavior: pb } : {}),
    request: requestToPostman(req),
    response: (it.examples ?? []).map(exampleToPostman),
  };
}

function collectionObject(col: Collection) {
  const auth = authToPostman(col.auth);
  const ev = events(col.preRequestScript, col.postResponseScript);
  return {
    info: {
      _postman_id: uid(),
      name: col.name,
      ...(col.description ? { description: col.description } : {}),
      schema: SCHEMA,
      _exporter_id: "pulse",
    },
    item: col.items.map(itemToPostman),
    ...(auth ? { auth } : {}),
    ...(ev ? { event: ev } : {}),
    ...((col.variables ?? []).length
      ? {
          variable: (col.variables ?? []).map((v) => ({
            key: v.key,
            value: v.value,
            type: v.secret ? "secret" : "string",
            ...(v.enabled ? {} : { disabled: true }),
            ...(v.description ? { description: v.description } : {}),
          })),
        }
      : {}),
  };
}

/** One collection as a Postman v2.1 file. */
export function collectionToPostman(col: Collection): string {
  return JSON.stringify(collectionObject(col), null, 2);
}

/** Everything (collections, environments, globals) in Postman's data-dump
 *  shape, which Pulse's Import also reads back. */
export function backupToPostman(collections: Collection[], envs: SavedEnvironment[], globals: KeyValue[]): string {
  return JSON.stringify(
    {
      version: 1,
      _exported_using: "Pulse",
      _exported_at: new Date().toISOString(),
      collections: collections.map(collectionObject),
      environments: envs.map((e) => JSON.parse(environmentToPostman(e))),
      globals: values(globals),
    },
    null,
    2,
  );
}
