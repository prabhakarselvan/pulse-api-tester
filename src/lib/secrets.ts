// Secret scanning for exports: finds credentials in collections,
// environments and globals (known token formats, auth fields, secret-named
// values, variables marked secret) and can produce a copy without them.

import type { Auth, Collection, CollectionItem, HttpRequest, KeyValue, SavedEnvironment } from "./types";

export interface SecretFinding {
  /** "Folder › Request › Headers › Authorization" */
  where: string;
  kind: string;
  /** Masked: "ghp_…9x" */
  preview: string;
}

/** Known credential formats. Patterns are anchored on their own prefixes, so a
 *  long random-looking string alone isn't reported. */
const PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: "Private key", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |)PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |)PRIVATE KEY-----|$)/g },
  { kind: "AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { kind: "GitLab token", re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { kind: "Slack token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { kind: "Slack webhook", re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/g },
  { kind: "Stripe key", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/g },
  { kind: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "Anthropic key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: "OpenAI key", re: /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{32,}/g },
  { kind: "SendGrid key", re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g },
  { kind: "Twilio key", re: /\bSK[0-9a-f]{32}\b/g },
  { kind: "npm token", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "JSON Web Token", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { kind: "Password in URL", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@{}]+:([^\s/@{}]{3,})@/gi },
];

/** A value made only of {{variables}} (or empty) holds no secret itself. */
export const isTemplateOnly = (v: string) => /^\s*(\{\{[^{}]+\}\}\s*)*$/.test(v);

const PLACEHOLDER = /^(<[^>]*>|\[[^\]]*\]|x+|\*+|•+|\.+|changeme|change[-_ ]?me|your[-_ ].*|todo|tbd|none|null|undefined|test|example|secret|password|token|redacted|xxx+)$/i;

const SECRET_NAME_PARTS = ["password", "passwd", "secret", "token", "apikey", "privatekey", "accesskey", "credential", "authorization", "sessionid", "cookie", "signature"];
const NOT_SECRET_NAME = /(url|uri|type|expires?|expiry|endpoint|name|prefix|method|header|location|path|count|length)$/;

/** Does this key/header/variable name usually hold a credential? */
export function looksSecretName(name: string): boolean {
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!n || NOT_SECRET_NAME.test(n)) return false;
  return SECRET_NAME_PARTS.some((p) => n.includes(p));
}

/** A literal value worth flagging (not a template, not a placeholder, not tiny). */
const literalSecret = (v: string) => {
  const t = v.trim();
  // "Bearer {{token}}" refers to a secret held elsewhere; it isn't one.
  const rest = t
    .replace(/\{\{[^{}]+\}\}/g, "")
    .replace(/^(bearer|basic|token|digest|apikey|api-key|bot|jwt|key)\b/i, "")
    .trim();
  return t.length >= 6 && rest.length > 0 && !isTemplateOnly(t) && !PLACEHOLDER.test(t) && !PLACEHOLDER.test(rest);
};

export function mask(v: string): string {
  const t = v.trim().replace(/\s+/g, " ");
  if (t.length <= 10) return "••••";
  return `${t.slice(0, 4)}…${t.slice(-2)}`;
}

export function detectInText(text: string): { kind: string; match: string; replacement: string }[] {
  const out: { kind: string; match: string; replacement: string }[] = [];
  if (!text) return out;
  for (const { kind, re } of PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      // Credentials made of {{variables}} are fine ("{{user}}:{{pass}}@").
      if (kind === "Password in URL") {
        if (isTemplateOnly(m[1] ?? "")) continue;
        // Keep the scheme and user; drop only ":password".
        out.push({ kind, match: m[0], replacement: m[0].slice(0, m[0].length - (m[1].length + 2)) + "@" });
        continue;
      }
      out.push({ kind, match: m[0], replacement: "" });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Walk every string that ends up in an export.

interface Slot {
  where: string;
  value: string;
  set: (v: string) => void;
  /** key / header / field name, for name-based detection */
  name?: string;
  /** an auth credential field */
  credential?: boolean;
  /** a variable the user marked secret */
  marked?: boolean;
  /** text that can hold several secrets (bodies, scripts) — redact matches only */
  freeText?: boolean;
}

const AUTH_CREDENTIALS: Record<string, string[]> = {
  "": ["token", "password", "apiKeyValue", "clientSecret", "accessToken", "refreshToken", "awsSecretKey", "awsSessionToken"],
  jwt: ["secret"],
  oauth1: ["consumerSecret", "token", "tokenSecret", "privateKey"],
  hawk: ["key"],
  edgegrid: ["clientToken", "clientSecret", "accessToken"],
  asap: ["privateKey"],
};

function authSlots(auth: Auth | undefined, where: string, out: Slot[]) {
  if (!auth || auth.kind === "none" || auth.kind === "inherit") return;
  const a = auth as unknown as Record<string, unknown>;
  for (const [group, fields] of Object.entries(AUTH_CREDENTIALS)) {
    const obj = (group ? a[group] : a) as Record<string, unknown> | undefined;
    if (!obj) continue;
    for (const f of fields) {
      const v = obj[f];
      if (typeof v === "string" && v) {
        out.push({ where: `${where} › Auth › ${group ? `${group}.` : ""}${f}`, value: v, set: (nv) => (obj[f] = nv), credential: true });
      }
    }
  }
}

function kvSlots(rows: KeyValue[] | undefined, where: string, out: Slot[], vars = false) {
  for (const kv of rows ?? []) {
    out.push({ where: `${where} › ${kv.key || "(unnamed)"}`, value: kv.value, set: (v) => (kv.value = v), name: kv.key, marked: vars && !!kv.secret });
  }
}

function requestSlots(req: HttpRequest | null | undefined, where: string, out: Slot[]) {
  if (!req) return;
  out.push({ where: `${where} › URL`, value: req.url, set: (v) => (req.url = v), freeText: true });
  kvSlots(req.queryParams, `${where} › Params`, out);
  kvSlots(req.headers, `${where} › Headers`, out);
  kvSlots(req.pathVariables, `${where} › Path variables`, out);
  const b = req.body;
  if (b) {
    out.push({ where: `${where} › Body`, value: b.raw, set: (v) => (b.raw = v), freeText: true });
    out.push({ where: `${where} › GraphQL variables`, value: b.graphqlVariables, set: (v) => (b.graphqlVariables = v), freeText: true });
    out.push({ where: `${where} › SOAP envelope`, value: b.soapEnvelope, set: (v) => (b.soapEnvelope = v), freeText: true });
    kvSlots(b.form, `${where} › Body`, out);
    for (const f of b.multipart ?? []) {
      if (f.kind === "text") out.push({ where: `${where} › Body › ${f.key || "(unnamed)"}`, value: f.value, set: (v) => (f.value = v), name: f.key });
    }
  }
  authSlots(req.auth, where, out);
  out.push({ where: `${where} › Pre-request script`, value: req.preRequestScript, set: (v) => (req.preRequestScript = v), freeText: true });
  out.push({ where: `${where} › Post-response script`, value: req.postResponseScript, set: (v) => (req.postResponseScript = v), freeText: true });
  if (req.clientKeyPem) out.push({ where: `${where} › Client key`, value: req.clientKeyPem, set: (v) => (req.clientKeyPem = v), credential: true });
  if (req.proxyUrl) out.push({ where: `${where} › Proxy`, value: req.proxyUrl, set: (v) => (req.proxyUrl = v), freeText: true });
}

function itemSlots(items: CollectionItem[], path: string, out: Slot[]) {
  for (const it of items) {
    const where = `${path}${it.name || "(unnamed)"}`;
    if (it.kind === "request") requestSlots(it.request, where, out);
    authSlots(it.auth, where, out);
    if (it.preRequestScript) out.push({ where: `${where} › Pre-request script`, value: it.preRequestScript, set: (v) => (it.preRequestScript = v), freeText: true });
    if (it.postResponseScript) out.push({ where: `${where} › Post-response script`, value: it.postResponseScript, set: (v) => (it.postResponseScript = v), freeText: true });
    for (const ex of it.examples ?? []) {
      const exWhere = `${where} › Example “${ex.name}”`;
      out.push({ where: exWhere, value: ex.body, set: (v) => (ex.body = v), freeText: true });
      kvSlots(ex.headers, `${exWhere} › Headers`, out);
      requestSlots(ex.request, exWhere, out);
    }
    if (it.children?.length) itemSlots(it.children, `${where} › `, out);
  }
}

function collectionSlots(col: Collection): Slot[] {
  const out: Slot[] = [];
  authSlots(col.auth, "Collection", out);
  kvSlots(col.variables, "Collection variables", out, true);
  if (col.preRequestScript) out.push({ where: "Collection › Pre-request script", value: col.preRequestScript, set: (v) => (col.preRequestScript = v), freeText: true });
  if (col.postResponseScript) out.push({ where: "Collection › Post-response script", value: col.postResponseScript, set: (v) => (col.postResponseScript = v), freeText: true });
  itemSlots(col.items, "", out);
  return out;
}

/** Findings for one slot, plus how to clean it. */
function inspect(s: Slot): { findings: SecretFinding[]; clean: () => void } {
  const findings: SecretFinding[] = [];
  const hits = detectInText(s.value);
  for (const h of hits) findings.push({ where: s.where, kind: h.kind, preview: mask(h.match) });
  let whole = false;
  if (!s.freeText && !hits.length && s.value) {
    if (s.marked && !isTemplateOnly(s.value)) {
      findings.push({ where: s.where, kind: "Variable marked secret", preview: mask(s.value) });
      whole = true;
    } else if (s.credential && literalSecret(s.value)) {
      findings.push({ where: s.where, kind: "Auth credential", preview: mask(s.value) });
      whole = true;
    } else if (s.name && looksSecretName(s.name) && literalSecret(s.value)) {
      findings.push({ where: s.where, kind: /^authorization$/i.test(s.name) ? "Authorization header" : "Secret-looking value", preview: mask(s.value) });
      whole = true;
    }
  }
  return {
    findings,
    clean: () => {
      if (whole || (hits.length && !s.freeText)) s.set("");
      else if (hits.length) {
        let v = s.value;
        for (const h of hits) v = v.split(h.match).join(h.replacement);
        s.set(v);
      }
    },
  };
}

function scan(slots: Slot[]): SecretFinding[] {
  return slots.flatMap((s) => inspect(s).findings);
}

function redact(slots: Slot[]) {
  for (const s of slots) inspect(s).clean();
}

export function scanCollection(col: Collection): SecretFinding[] {
  return scan(collectionSlots(structuredClone(col)));
}

/** A copy without the secrets the scan reports (values blanked). */
export function redactCollection(col: Collection): Collection {
  const copy = structuredClone(col);
  redact(collectionSlots(copy));
  return copy;
}

const envSlots = (vars: KeyValue[], label: string) => {
  const out: Slot[] = [];
  kvSlots(vars, label, out, true);
  return out;
};

export function scanEnvironment(env: SavedEnvironment): SecretFinding[] {
  return scan(envSlots(structuredClone(env.variables), env.name || "Environment"));
}

export function redactEnvironment(env: SavedEnvironment): SavedEnvironment {
  const copy = structuredClone(env);
  redact(envSlots(copy.variables, copy.name));
  return copy;
}

export function scanVariables(vars: KeyValue[], label: string): SecretFinding[] {
  return scan(envSlots(structuredClone(vars), label));
}

export function redactVariables(vars: KeyValue[]): KeyValue[] {
  const copy = structuredClone(vars);
  redact(envSlots(copy, ""));
  return copy;
}
