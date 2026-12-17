// What Pulse adds to a request on its own when it's sent (Postman's "hidden"
// headers), mirroring src-tauri/src/net/client.rs so the Headers tab shows
// exactly what goes on the wire.

import type { HttpRequest, KeyValue } from "./types";

export interface AutoHeader {
  name: string;
  value: string;
  /** Why it's there, in a few words. */
  note: string;
  /** Can be switched off per request. */
  toggleable: boolean;
  /** Switched off by the user. */
  disabled: boolean;
  /** An enabled header of the same name in the request replaces it. */
  overridden: boolean;
}

/** Fallback when the app can't be asked (tests, older backend). */
export const FALLBACK_DEFAULTS: KeyValue[] = [
  { enabled: true, key: "User-Agent", value: "Pulse" },
  { enabled: true, key: "Accept", value: "*/*" },
  { enabled: true, key: "Accept-Encoding", value: "gzip, deflate, br, zstd" },
  { enabled: true, key: "Cache-Control", value: "no-cache" },
];

/** The Content-Type the backend derives from the body (build_body). */
export function bodyContentType(req: HttpRequest): { value: string; note: string } | null {
  const b = req.body;
  switch (b.mode) {
    case "json":
      return { value: "application/json", note: "from the JSON body" };
    case "graphql":
      return { value: "application/json", note: "GraphQL is sent as JSON" };
    case "text":
      return { value: "text/plain; charset=utf-8", note: "from the Text body" };
    case "xml":
      return { value: "application/xml", note: "from the XML body" };
    case "html":
      return { value: "text/html; charset=utf-8", note: "from the HTML body" };
    case "javascript":
      return { value: "application/javascript", note: "from the JavaScript body" };
    case "form":
      return { value: "application/x-www-form-urlencoded", note: "from the form body" };
    case "multipart":
      return { value: "multipart/form-data; boundary=…", note: "boundary generated when sent" };
    case "binary":
      return b.binaryPath.trim() ? { value: "(from the file type)", note: "guessed from the file extension" } : null;
    case "soap":
      if (b.soapVersion === "1.2") {
        const action = b.soapAction.trim();
        return {
          value: action ? `application/soap+xml; charset=utf-8; action="${action}"` : "application/soap+xml; charset=utf-8",
          note: "SOAP 1.2",
        };
      }
      return { value: "text/xml; charset=utf-8", note: "SOAP 1.1" };
    default:
      return null;
  }
}

function hostOf(url: string): string {
  const rest = url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  return rest.split(/[/?#]/)[0] || "(from the URL)";
}

function authHeader(req: HttpRequest): { name: string; note: string } | null {
  const a = req.auth;
  switch (a.kind) {
    case "bearer":
    case "basic":
    case "oauth2":
      return { name: "Authorization", note: "from the Auth tab" };
    case "digest":
      return { name: "Authorization", note: "Digest, after the server's challenge" };
    case "awsv4":
      return a.awsAddTo === "query" ? null : { name: "Authorization", note: "AWS Signature v4 (plus X-Amz-Date)" };
    case "apikey":
      return a.apiKeyIn === "header" && a.apiKeyName.trim() ? { name: a.apiKeyName.trim(), note: "API key from the Auth tab" } : null;
    case "jwt":
      return a.jwt?.addTo === "query" ? null : { name: "Authorization", note: "JWT signed on every send" };
    case "asap":
      return { name: "Authorization", note: "ASAP token signed on every send" };
    case "oauth1":
      return a.oauth1?.addTo === "query" ? null : { name: "Authorization", note: "OAuth 1.0 signature, per send" };
    case "hawk":
      return { name: "Authorization", note: "Hawk MAC, per send" };
    case "edgegrid":
      return { name: "Authorization", note: "EdgeGrid signature, per send" };
    case "inherit":
      return { name: "Authorization", note: "inherited from the collection or folder, if set" };
    default:
      return null;
  }
}

const hasBody = (req: HttpRequest) => req.body.mode !== "none";

export function autoHeaders(req: HttpRequest, defaults: KeyValue[] = FALLBACK_DEFAULTS): AutoHeader[] {
  const own = new Set(req.headers.filter((h) => h.enabled && h.key.trim()).map((h) => h.key.trim().toLowerCase()));
  const off = new Set((req.disabledAutoHeaders ?? []).map((n) => n.trim().toLowerCase()));
  const row = (name: string, value: string, note: string, toggleable: boolean): AutoHeader => ({
    name,
    value,
    note,
    toggleable,
    disabled: toggleable && off.has(name.toLowerCase()),
    overridden: own.has(name.toLowerCase()),
  });
  const out: AutoHeader[] = [row("Host", hostOf(req.url), "from the URL", false)];
  for (const d of defaults) out.push(row(d.key, d.value, "added by Pulse", true));
  const ct = bodyContentType(req);
  if (ct) out.push(row("Content-Type", ct.value, ct.note, true));
  if (hasBody(req)) out.push(row("Content-Length", "(calculated when sent)", "size of the body", false));
  const auth = authHeader(req);
  if (auth) out.push(row(auth.name, "…", auth.note, false));
  if (req.body.mode === "soap" && req.body.soapVersion !== "1.2") {
    out.push(row("SOAPAction", `"${req.body.soapAction.trim()}"`, "SOAP 1.1 operation", false));
  }
  return out;
}
