// Detect `{{variable}}` references in a request and tell which ones won't
// resolve, so the UI can warn before a request is sent with a literal
// `{{baseUrl}}` in it. This mirrors the backend's substitution (commands.rs:
// `apply_vars` / `substitute_request`) so the warning matches what actually
// gets sent — same fields, same no-trim matching, same dynamic-var set.

import type { Auth, Body, HttpRequest } from "./types";
import { DYNAMIC_VARS as DYNAMIC_CATALOG } from "./dynamic";

/** Every `{{$name}}` dynamic variable Pulse resolves on send: generated on the
 *  frontend (./dynamic.ts) and passed to the backend, which also has built-in
 *  fallbacks for the core few (`dynamic_var` in src-tauri/src/commands.rs). */
export const DYNAMIC_VARS = new Set(DYNAMIC_CATALOG.map((d) => d.name));

// Inner content between `{{` and `}}`, no trimming (the backend doesn't trim).
const VAR_RE = /\{\{([^{}]+?)\}\}/g;

function pushRefs(into: Set<string>, ...texts: (string | undefined)[]) {
  for (const t of texts) {
    if (!t || !t.includes("{{")) continue;
    for (const m of t.matchAll(VAR_RE)) into.add(m[1]);
  }
}

function authRefs(into: Set<string>, auth: Auth) {
  switch (auth.kind) {
    case "bearer":
      pushRefs(into, auth.token);
      break;
    case "basic":
    case "digest":
      pushRefs(into, auth.username, auth.password);
      break;
    case "apikey":
      pushRefs(into, auth.apiKeyName, auth.apiKeyValue);
      break;
    case "oauth2":
      pushRefs(
        into,
        auth.authUrl,
        auth.redirectUri,
        auth.tokenUrl,
        auth.clientId,
        auth.clientSecret,
        auth.scope,
        auth.audience,
        auth.username,
        auth.password,
        auth.accessToken,
      );
      break;
    case "awsv4":
      pushRefs(
        into,
        auth.awsAccessKey,
        auth.awsSecretKey,
        auth.awsRegion,
        auth.awsService,
        auth.awsSessionToken,
      );
      break;
    case "jwt":
      pushRefs(into, auth.jwt?.secret, auth.jwt?.payload, auth.jwt?.headers);
      break;
    case "asap":
      pushRefs(into, auth.asap?.issuer, auth.asap?.subject, auth.asap?.audience, auth.asap?.keyId, auth.asap?.privateKey, auth.asap?.claims);
      break;
    case "oauth1":
      pushRefs(
        into,
        auth.oauth1?.consumerKey,
        auth.oauth1?.consumerSecret,
        auth.oauth1?.token,
        auth.oauth1?.tokenSecret,
        auth.oauth1?.privateKey,
        auth.oauth1?.realm,
        auth.oauth1?.callback,
        auth.oauth1?.verifier,
      );
      break;
    case "hawk":
      pushRefs(into, auth.hawk?.id, auth.hawk?.key, auth.hawk?.ext);
      break;
    case "edgegrid":
      pushRefs(into, auth.edgegrid?.clientToken, auth.edgegrid?.clientSecret, auth.edgegrid?.accessToken);
      break;
    // "none" / "inherit": nothing of our own to resolve here.
  }
}

function bodyRefs(into: Set<string>, body: Body) {
  switch (body.mode) {
    case "json":
    case "text":
    case "xml":
    case "html":
    case "javascript":
      pushRefs(into, body.raw);
      break;
    case "graphql":
      pushRefs(into, body.raw, body.graphqlVariables);
      break;
    case "form":
      for (const kv of body.form) if (kv.enabled) pushRefs(into, kv.key, kv.value);
      break;
    case "multipart":
      for (const mp of body.multipart) if (mp.enabled) pushRefs(into, mp.key, mp.value);
      break;
    case "binary":
      pushRefs(into, body.binaryPath);
      break;
    case "soap":
      pushRefs(into, body.soapAction, body.soapEnvelope);
      break;
  }
}

/** Every distinct `{{name}}` referenced by the parts of `req` that get sent,
 *  in first-seen order. Only enabled params/headers are considered. */
export function collectVarRefs(req: HttpRequest): string[] {
  const refs = new Set<string>();
  if (req.mode === "grpc") {
    // A gRPC call sends the address, metadata, auth and the message.
    pushRefs(refs, req.url, req.proxyUrl);
    for (const h of req.headers) if (h.enabled) pushRefs(refs, h.key, h.value);
    pushRefs(refs, req.grpc?.message ?? "");
    authRefs(refs, req.auth);
    return [...refs];
  }
  pushRefs(refs, req.url, req.proxyUrl);
  for (const q of req.queryParams) if (q.enabled) pushRefs(refs, q.key, q.value);
  for (const p of req.pathVariables ?? []) if (p.enabled) pushRefs(refs, p.value);
  for (const h of req.headers) if (h.enabled) pushRefs(refs, h.key, h.value);
  bodyRefs(refs, req.body);
  authRefs(refs, req.auth);
  return [...refs];
}

/** True when `name` resolves: a supported dynamic var, or a key present in the
 *  active variable set. Anything else (incl. an unsupported `$faker` var) is
 *  reported as undefined, matching the backend leaving it a literal. */
export function isResolvable(name: string, vars: Record<string, string>): boolean {
  if (name.startsWith("$")) return DYNAMIC_VARS.has(name);
  return Object.prototype.hasOwnProperty.call(vars, name);
}

/** The referenced variables that won't resolve with `vars`, first-seen order. */
export function undefinedVars(req: HttpRequest, vars: Record<string, string>): string[] {
  return collectVarRefs(req).filter((n) => !isResolvable(n, vars));
}
