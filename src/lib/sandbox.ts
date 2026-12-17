/* eslint-disable @typescript-eslint/no-explicit-any */
// The pre-request / post-response script runtime, as a pure module.
//
// `scriptWorker.ts` runs it inside a Web Worker (no DOM, no Tauri, no direct
// network); tests run it in Node. Everything the script can reach is built
// here: a Postman-compatible `pm` API (variable scopes, request/response,
// tests, sendRequest through the host, execution control, visualizer), a
// chai-like `expect`, captured `console`, `require()` shims, and the legacy
// globals older Postman collections still use (`tests[...]`, `postman.*`,
// `responseBody`, …).

import CryptoJS from "crypto-js";
import lodash from "lodash";
import moment from "moment";
import { Buffer } from "buffer";
import type { HttpRequest, HttpResponse, KeyValue } from "./types";
import { validateJsonSchema } from "./jsonSchema";
import { paramsFromUrl, splitUrl, urlFromParams } from "./urlParams";
import { generateDynamicValue } from "./dynamic";
import { xml2Json, xmlToJs, type Xml2JsOptions } from "./xml2json";
import { parseCsv } from "./csv";

export interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
  skipped?: boolean;
}

export interface LogLine {
  level: string;
  text: string;
}

/** Variable scopes, narrowest last. `get` resolves
 *  local → iterationData → environment → collection → globals. */
export interface SandboxScopes {
  globals: Record<string, string>;
  collection: Record<string, string>;
  environment: Record<string, string>;
  local: Record<string, string>;
  iterationData: Record<string, string>;
}

export interface SandboxInfo {
  requestName?: string;
  requestId?: string;
  iteration?: number;
  iterationCount?: number;
  environmentName?: string;
  collectionName?: string;
}

/** A cookie as scripts see it (the jar's shape; `expires` in ms or a date string). */
export interface JarCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number | string | null;
  maxAge?: number;
  httpOnly?: boolean;
  secure?: boolean;
  hostOnly?: boolean;
  sameSite?: string;
}

/** Cookie-jar operations a script can ask the host to perform. */
export type CookieJarOp =
  | { action: "getAll"; url: string }
  | { action: "set"; url: string; setCookie: string }
  | { action: "unset"; url: string; name: string }
  | { action: "clear"; url: string };

export interface SandboxInput {
  phase: "pre" | "post";
  code: string;
  request: HttpRequest;
  response: HttpResponse | null;
  scopes: SandboxScopes;
  info?: SandboxInfo;
  /** Jar cookies for the request URL (pm.cookies). */
  cookies?: JarCookie[];
}

export interface SandboxHost {
  /** Send a request on the script's behalf (pm.sendRequest). */
  sendRequest?: (req: HttpRequest) => Promise<HttpResponse>;
  /** Read or change the app's cookie jar (pm.cookies.jar()). */
  cookieJar?: (op: CookieJarOp) => Promise<unknown>;
}

/** Set-Cookie syntax for a script-supplied cookie. */
export function toSetCookie(c: JarCookie): string {
  const parts = [`${c.name}=${c.value ?? ""}`];
  if (c.domain) parts.push(`Domain=${c.domain}`);
  if (c.path) parts.push(`Path=${c.path}`);
  if (c.expires != null && c.expires !== "") {
    const d = new Date(typeof c.expires === "number" ? c.expires : String(c.expires));
    if (!Number.isNaN(d.getTime())) parts.push(`Expires=${d.toUTCString()}`);
  }
  if (c.maxAge != null) parts.push(`Max-Age=${c.maxAge}`);
  if (c.secure) parts.push("Secure");
  if (c.httpOnly) parts.push("HttpOnly");
  if (c.sameSite) parts.push(`SameSite=${c.sameSite}`);
  return parts.join("; ");
}

/** Postman's cookie object shape for a jar cookie. */
function pmCookie(c: JarCookie): Record<string, unknown> {
  const expires = typeof c.expires === "number" ? new Date(c.expires).toUTCString() : c.expires || undefined;
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path ?? "/",
    expires,
    httpOnly: !!c.httpOnly,
    secure: !!c.secure,
    hostOnly: !!c.hostOnly,
    session: expires === undefined,
  };
}

export interface SandboxExecution {
  /** Runner: name/id of the next request, null to stop; undefined = unchanged. */
  nextRequest?: string | null;
  /** Pre-request: skip sending this request. */
  skip?: boolean;
}

export interface SandboxOutput {
  request: HttpRequest;
  scopes: SandboxScopes;
  tests: TestResult[];
  logs: LogLine[];
  error: string | null;
  execution: SandboxExecution;
  visualizer: { template: string; data: unknown } | null;
}

const errMsg = (err: any) => (err && err.message ? err.message : String(err));
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const toStr = (v: any) => (v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
const j = (x: any) => {
  if (typeof x === "string") return `'${x}'`;
  try {
    return JSON.stringify(x);
  } catch {
    return String(x);
  }
};

function deepEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (a !== a && b !== b) return true; // NaN === NaN (chai semantics)
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (a instanceof Date || b instanceof Date)
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => has(b, k) && deepEqual(a[k], b[k]));
}

const typeName = (x: any) => (x === null ? "null" : Array.isArray(x) ? "array" : typeof x);
function lengthOf(x: any): number | undefined {
  if (x == null) return undefined;
  if (typeof x.length === "number") return x.length;
  if (typeof x === "object") return Object.keys(x).length;
  return undefined;
}
function sameMembers(a: any, b: any): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const used: boolean[] = [];
  return a.every((x) => {
    const k = b.findIndex((y, i) => !used[i] && deepEqual(x, y));
    if (k < 0) return false;
    used[k] = true;
    return true;
  });
}

/** Read `a.b[0].c` (or ["a","b",0,"c"]) out of a value. */
function getPath(obj: any, path: string | (string | number)[]): any {
  const parts = Array.isArray(path)
    ? path
    : String(path)
        .replace(/\[(\d+)\]/g, ".$1")
        .split(".")
        .filter((p) => p !== "");
  return parts.reduce((o: any, p) => (o == null ? undefined : o[p as any]), obj);
}

function uuid4(): string {
  const c: any = (globalThis as any).crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const w = CryptoJS.lib.WordArray.random(16).toString();
  const v = (parseInt(w[16], 16) & 0x3) | 0x8;
  return `${w.slice(0, 8)}-${w.slice(8, 12)}-4${w.slice(13, 16)}-${v.toString(16)}${w.slice(17, 20)}-${w.slice(20, 32)}`;
}

/** Dynamic variables for replaceIn — the same catalog sends use. */
function dynamicVar(name: string): string | undefined {
  return generateDynamicValue(name) ?? undefined;
}

function replaceVars(s: string, lookup: (k: string) => string | undefined): string {
  if (typeof s !== "string" || s.indexOf("{{") < 0) return s;
  return s.replace(/\{\{([^{}]+?)\}\}/g, (whole, name: string) => {
    const v = name.startsWith("$") ? dynamicVar(name) : lookup(name);
    return v === undefined ? whole : v;
  });
}

// --- chai-like expect ------------------------------------------------------

function makeChain(actual: any, negate: boolean, deep: boolean): any {
  function chk(cond: boolean, msg: string) {
    const ok = negate ? !cond : cond;
    if (ok) return;
    if (negate) msg = msg.indexOf(" to ") !== -1 ? msg.replace(" to ", " to not ") : `not: ${msg}`;
    throw new Error(msg);
  }
  const isResponse = actual && typeof actual === "object" && typeof actual.code === "number" && typeof actual.text === "function";
  const self: any = {};

  self.equal = self.equals = self.eq = (x: any) => {
    chk(deep ? deepEqual(actual, x) : actual === x, `expected ${j(actual)}${deep ? " to deeply equal " : " to equal "}${j(x)}`);
    return self;
  };
  self.eql = self.eqls = (x: any) => {
    chk(deepEqual(actual, x), `expected ${j(actual)} to deeply equal ${j(x)}`);
    return self;
  };
  self.include = self.includes = self.contain = self.contains = (x: any) => {
    let ok: boolean;
    if (actual == null) ok = false;
    else if (typeof actual === "string") ok = actual.indexOf(x) !== -1;
    else if (Array.isArray(actual)) ok = actual.some((v) => deepEqual(v, x));
    else if (typeof actual === "object") {
      ok = x !== null && typeof x === "object" ? Object.keys(x).every((k) => deepEqual(actual[k], x[k])) : has(actual, x);
    } else ok = false;
    chk(ok, `expected ${j(actual)} to include ${j(x)}`);
    return self;
  };
  self.string = (sub: string) => {
    chk(typeof actual === "string" && actual.indexOf(sub) !== -1, `expected ${j(actual)} to contain string ${j(sub)}`);
    return self;
  };
  self.match = self.matches = (re: RegExp) => {
    chk(re.test(actual), `expected ${j(actual)} to match ${re}`);
    return self;
  };
  self.above = self.greaterThan = self.gt = (n: number) => {
    chk(actual > n, `expected ${j(actual)} to be above ${n}`);
    return self;
  };
  self.below = self.lessThan = self.lt = (n: number) => {
    chk(actual < n, `expected ${j(actual)} to be below ${n}`);
    return self;
  };
  self.least = self.gte = (n: number) => {
    chk(actual >= n, `expected ${j(actual)} to be at least ${n}`);
    return self;
  };
  self.most = self.lte = (n: number) => {
    chk(actual <= n, `expected ${j(actual)} to be at most ${n}`);
    return self;
  };
  self.within = (lo: number, hi: number) => {
    chk(actual >= lo && actual <= hi, `expected ${j(actual)} to be within ${lo}..${hi}`);
    return self;
  };
  self.closeTo = self.approximately = (n: number, d: number) => {
    chk(typeof actual === "number" && Math.abs(actual - n) <= d, `expected ${j(actual)} to be close to ${n} +/- ${d}`);
    return self;
  };
  self.a = self.an = (t: string) => {
    const article = /^[aeiou]/i.test(String(t)) ? "an" : "a";
    chk(typeName(actual) === t, `expected ${j(actual)} to be ${article} ${t}`);
    return self;
  };
  self.instanceOf = self.instanceof = (ctor: any) => {
    chk(actual instanceof ctor, `expected ${j(actual)} to be an instance of ${ctor && ctor.name ? ctor.name : String(ctor)}`);
    return self;
  };
  self.property = self.ownProperty = function (k: string, v?: any) {
    const present = (typeof actual === "object" || typeof actual === "function") && actual != null && k in Object(actual);
    if (arguments.length > 1) chk(present && deepEqual(actual[k], v), `expected object to have property ${j(k)} of ${j(v)}`);
    else chk(present, `expected object to have property ${j(k)}`);
    return self;
  };
  self.nested = self;
  self.lengthOf = self.length = (n: number) => {
    const L = lengthOf(actual);
    chk(L === n, `expected ${j(actual)} to have length ${n} but got ${L}`);
    return self;
  };
  self.members = (arr: any[]) => {
    chk(sameMembers(actual, arr), `expected ${j(actual)} to have the same members as ${j(arr)}`);
    return self;
  };
  self.keys = self.key = (...args: any[]) => {
    const want = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
    const got = actual && typeof actual === "object" ? Object.keys(actual) : [];
    chk(want.every((k: any) => got.indexOf(String(k)) !== -1), `expected ${j(actual)} to have keys ${j(want)}`);
    return self;
  };
  self.oneOf = (list: any[]) => {
    chk(Array.isArray(list) && list.some((x) => deepEqual(actual, x)), `expected ${j(actual)} to be one of ${j(list)}`);
    return self;
  };
  // `.status` works on numbers and on response objects (chai-postman style).
  self.status = (c: number | string) => {
    if (isResponse) {
      const ok = typeof c === "number" ? actual.code === c : actual.status === c;
      chk(ok, `expected response to have status ${j(c)} but got ${actual.code} ${actual.status}`);
    } else chk(actual === c, `expected status ${c} but got ${j(actual)}`);
    return self;
  };
  self.header = function (name: string, value?: string) {
    const v = isResponse ? actual.headers.get(name) : undefined;
    if (arguments.length > 1) chk(v === value, `expected response header ${j(name)} to be ${j(value)} but got ${j(v)}`);
    else chk(v !== undefined, `expected response to have header ${j(name)}`);
    return self;
  };
  self.jsonSchema = (schema: any) => {
    const data = isResponse ? actual.json() : actual;
    const r = validateJsonSchema(schema, data);
    chk(r.valid, `expected data to satisfy schema but found errors: ${r.errors.map((e) => `${e.path || "(root)"} ${e.message}`).join("; ")}`);
    return self;
  };
  self.throw = self.throws = () => {
    let threw = false;
    try {
      if (typeof actual === "function") actual();
    } catch {
      threw = true;
    }
    chk(threw, "expected function to throw");
    return self;
  };

  const words = ["to", "be", "been", "is", "that", "which", "and", "has", "have", "with", "of", "same", "but", "does", "still", "also", "own", "ordered", "any", "all", "at"];
  for (const name of words) Object.defineProperty(self, name, { configurable: true, get: () => self });
  Object.defineProperty(self, "not", { configurable: true, get: () => makeChain(actual, !negate, deep) });
  Object.defineProperty(self, "deep", { configurable: true, get: () => makeChain(actual, negate, true) });

  const term = (name: string, cond: () => boolean, msg: () => string) =>
    Object.defineProperty(self, name, {
      configurable: true,
      get: () => {
        chk(cond(), msg());
        return () => self;
      },
    });
  term("ok", () => !!actual, () => `expected ${j(actual)} to be ok`);
  term("true", () => actual === true, () => `expected ${j(actual)} to be true`);
  term("false", () => actual === false, () => `expected ${j(actual)} to be false`);
  term("null", () => actual === null, () => `expected ${j(actual)} to be null`);
  term("undefined", () => actual === undefined, () => `expected ${j(actual)} to be undefined`);
  term("exist", () => actual !== null && actual !== undefined, () => `expected ${j(actual)} to exist`);
  term("empty", () => lengthOf(actual) === 0, () => `expected ${j(actual)} to be empty`);
  term("NaN", () => actual !== actual, () => `expected ${j(actual)} to be NaN`);
  return self;
}

function expect(actual: any) {
  return makeChain(actual, false, false);
}
expect.fail = (msg?: string) => {
  throw new Error(msg || "expect.fail()");
};

// --- Postman-style lists ----------------------------------------------------

interface ListItem {
  key: string;
  value: string;
  disabled?: boolean;
  [k: string]: any;
}

/** A PropertyList over an array of {enabled,key,value} rows. */
function propertyList(get: () => any[], set: (rows: any[]) => void, caseless: boolean, toItem?: (r: any) => ListItem, fromItem?: (i: any) => any) {
  const same = (a: string, b: string) => (caseless ? a.toLowerCase() === b.toLowerCase() : a === b);
  const item = toItem ?? ((r: any): ListItem => ({ key: r.key, value: r.value, disabled: !r.enabled }));
  const row = fromItem ?? ((i: any) => ({ enabled: !i.disabled, key: String(i.key ?? ""), value: toStr(i.value) }));
  const enabled = () => get().filter((r) => r.enabled);
  return {
    add(i: any) {
      set([...get(), row(i)]);
    },
    append(i: any) {
      set([...get(), row(i)]);
    },
    upsert(i: any) {
      const rows = get();
      const k = String(i.key ?? "");
      const idx = rows.findIndex((r) => same(r.key, k));
      if (idx < 0) set([...rows, row(i)]);
      // Update in place, keeping the existing key's spelling (e.g. header case).
      else set(rows.map((r, n) => (n === idx ? { ...r, ...row(i), key: r.key } : r)));
    },
    remove(pred: any) {
      set(get().filter((r) => (typeof pred === "function" ? !pred(item(r)) : !same(r.key, String(pred)))));
    },
    clear() {
      set([]);
    },
    get(k: string) {
      const hit = enabled().find((r) => same(r.key, String(k)));
      return hit ? hit.value : undefined;
    },
    one(k: string) {
      const hit = enabled().find((r) => same(r.key, String(k)));
      return hit ? item(hit) : undefined;
    },
    has(k: string, v?: string) {
      return enabled().some((r) => same(r.key, String(k)) && (v === undefined || r.value === v));
    },
    toObject() {
      const o: Record<string, string> = {};
      for (const r of enabled()) o[r.key] = r.value;
      return o;
    },
    all() {
      return get().map(item);
    },
    each(fn: (i: ListItem) => void) {
      get().map(item).forEach(fn);
    },
    forEach(fn: (i: ListItem) => void) {
      get().map(item).forEach(fn);
    },
    map(fn: (i: ListItem) => any) {
      return get().map(item).map(fn);
    },
    filter(fn: (i: ListItem) => boolean) {
      return get().map(item).filter(fn);
    },
    find(fn: (i: ListItem) => boolean) {
      return get().map(item).find(fn);
    },
    count() {
      return get().length;
    },
    get length() {
      return get().length;
    },
  };
}

function parseSetCookies(headers: KeyValue[]): { name: string; value: string; [k: string]: any }[] {
  return headers
    .filter((h) => h.key.toLowerCase() === "set-cookie")
    .map((h) => {
      const [first, ...attrs] = h.value.split(";");
      const eq = first.indexOf("=");
      const c: any = { name: first.slice(0, eq).trim(), value: first.slice(eq + 1).trim() };
      for (const a of attrs) {
        const [k, ...v] = a.split("=");
        const key = k.trim().toLowerCase();
        if (key) c[key === "httponly" ? "httpOnly" : key] = v.length ? v.join("=").trim() : true;
      }
      return c;
    });
}

/** The pm.response-style object for a response (also used for sendRequest results). */
function makeResponseApi(response: HttpResponse) {
  const headers: KeyValue[] = Array.isArray(response.headers) ? response.headers : [];
  const text = response.body ?? "";
  let parsed: any;
  let parsedOk = false;
  const json = () => {
    if (!parsedOk) {
      parsed = JSON.parse(text || "null");
      parsedOk = true;
    }
    return parsed;
  };
  const headerList = propertyList(() => headers.map((h) => ({ enabled: true, key: h.key, value: h.value })), () => {}, true);
  const ctype = (headerList.get("content-type") || response.contentType || "").toLowerCase();
  const cookies = parseSetCookies(headers);
  const code = response.status;
  const statusText = response.statusText;
  const headerBytes = headers.reduce((n, h) => n + h.key.length + h.value.length + 4, 0);

  const assertions = (negate: boolean): any => {
    const chk = (cond: boolean, msg: string) => {
      if (negate ? cond : !cond) throw new Error(negate ? `expected not: ${msg}` : msg);
    };
    const have: any = {
      status(c: number | string) {
        if (typeof c === "number") chk(code === c, `expected response to have status code ${c} but got ${code}`);
        else chk(statusText === c, `expected response to have status reason '${c}' but got '${statusText}'`);
      },
      header(name: string, value?: string) {
        const v = headerList.get(name);
        if (arguments.length < 2) chk(v !== undefined, `expected response to have header ${name}`);
        else chk(v === value, `expected response header ${name} to be '${value}' but got '${v}'`);
      },
      body(expected?: string | RegExp) {
        if (arguments.length === 0) chk(text.length > 0, "expected response to have content in body");
        else if (expected instanceof RegExp) chk(expected.test(text), `expected response body to match ${expected}`);
        else chk(text === String(expected), `expected response body to equal ${j(expected)}`);
      },
      jsonBody(path?: string, value?: any) {
        let data: any;
        try {
          data = json();
        } catch {
          chk(false, "expected response body to be a valid json");
          return;
        }
        if (arguments.length === 0) return chk(true, "");
        const got = getPath(data, path!);
        if (arguments.length < 2) chk(got !== undefined, `expected response body json to have path ${j(path)}`);
        else chk(deepEqual(got, value), `expected response body json at ${j(path)} to equal ${j(value)} but got ${j(got)}`);
      },
      jsonSchema(schema: any) {
        let data: any;
        try {
          data = json();
        } catch {
          chk(false, "expected response body to be a valid json");
          return;
        }
        const r = validateJsonSchema(schema, data);
        chk(r.valid, `expected data to satisfy schema but found errors: ${r.errors.map((e) => `${e.path || "(root)"} ${e.message}`).join("; ")}`);
      },
    };
    const be: any = {};
    const defs: Record<string, () => boolean> = {
      ok: () => code === 200,
      success: () => code >= 200 && code < 300,
      accepted: () => code === 202,
      badRequest: () => code === 400,
      unauthorized: () => code === 401,
      forbidden: () => code === 403,
      notFound: () => code === 404,
      rateLimited: () => code === 429,
      info: () => code >= 100 && code < 200,
      redirection: () => code >= 300 && code < 400,
      clientError: () => code >= 400 && code < 500,
      serverError: () => code >= 500,
      error: () => code >= 400,
      withBody: () => text.length > 0,
      json: () => ctype.includes("json"),
      html: () => ctype.includes("html"),
      xml: () => ctype.includes("xml"),
    };
    for (const [name, test] of Object.entries(defs)) {
      Object.defineProperty(be, name, {
        get: () => {
          chk(test(), `expected response to be ${name} (status ${code}${ctype ? `, ${ctype}` : ""})`);
          return be;
        },
      });
    }
    const chain: any = { have, be, a: be, an: be };
    Object.defineProperty(chain, "not", { get: () => assertions(!negate) });
    return chain;
  };

  return {
    code,
    status: statusText,
    reason: () => statusText,
    responseTime: response.timings ? response.timings.totalMs : 0,
    responseSize: response.bodySizeBytes ?? text.length,
    headers: headerList,
    cookies: {
      get: (n: string) => cookies.find((c) => c.name === n)?.value,
      has: (n: string) => cookies.some((c) => c.name === n),
      toObject: () => Object.fromEntries(cookies.map((c) => [c.name, c.value])),
      all: () => cookies.slice(),
    },
    text: () => text,
    json,
    size: () => ({ body: response.bodySizeBytes ?? text.length, header: headerBytes, total: (response.bodySizeBytes ?? text.length) + headerBytes }),
    get to() {
      return assertions(false);
    },
  };
}

/** Accept a Postman-style request (string URL or {url, method, header, body})
 *  for pm.sendRequest and turn it into a Pulse request. */
function toPulseRequest(x: any): HttpRequest {
  const base: any = {
    method: "GET",
    url: "",
    queryParams: [],
    headers: [],
    body: { mode: "none", raw: "", form: [], multipart: [], graphqlVariables: "", binaryPath: "", soapVersion: "1.1", soapAction: "", soapEnvelope: "" },
    auth: { kind: "none" },
    followRedirects: true,
    timeoutMs: 30000,
    verifyTls: true,
  };
  if (typeof x === "string") return { ...base, url: x };
  if (!x || typeof x !== "object") throw new Error("pm.sendRequest needs a URL or a request object");
  const url = typeof x.url === "string" ? x.url : x.url && typeof x.url === "object" ? x.url.raw ?? String(x.url) : "";
  const hdr = x.header ?? x.headers;
  const headers: KeyValue[] = Array.isArray(hdr)
    ? hdr.filter((h: any) => h && h.key).map((h: any) => ({ enabled: !h.disabled, key: String(h.key), value: toStr(h.value) }))
    : hdr && typeof hdr === "object"
      ? Object.entries(hdr).map(([k, v]) => ({ enabled: true, key: k, value: toStr(v) }))
      : [];
  const req: any = { ...base, method: String(x.method || "GET").toUpperCase(), url, headers };
  const b = x.body;
  if (b && typeof b === "object") {
    if (b.mode === "raw") {
      const lang = b.options?.raw?.language;
      const ct = headers.find((h) => h.key.toLowerCase() === "content-type")?.value ?? "";
      req.body = { ...base.body, mode: lang === "json" || /json/i.test(ct) ? "json" : "text", raw: toStr(b.raw) };
    } else if (b.mode === "urlencoded") {
      req.body = { ...base.body, mode: "form", form: (b.urlencoded || []).map((f: any) => ({ enabled: !f.disabled, key: String(f.key), value: toStr(f.value) })) };
    } else if (b.mode === "formdata") {
      req.body = {
        ...base.body,
        mode: "multipart",
        multipart: (b.formdata || []).map((f: any) => ({ enabled: !f.disabled, key: String(f.key), kind: "text", value: toStr(f.value) })),
      };
    } else if (b.mode === "graphql") {
      req.body = { ...base.body, mode: "graphql", raw: toStr(b.graphql?.query), graphqlVariables: toStr(b.graphql?.variables ?? {}) };
    }
  }
  return req;
}

// --- the runtime ------------------------------------------------------------

export function executeScript(input: SandboxInput, host: SandboxHost = {}): Promise<SandboxOutput> {
  const scopes: SandboxScopes = {
    globals: { ...(input.scopes?.globals ?? {}) },
    collection: { ...(input.scopes?.collection ?? {}) },
    environment: { ...(input.scopes?.environment ?? {}) },
    local: { ...(input.scopes?.local ?? {}) },
    iterationData: { ...(input.scopes?.iterationData ?? {}) },
  };
  const info = input.info ?? {};
  const logs: LogLine[] = [];
  const tests: TestResult[] = [];
  const pending: Promise<unknown>[] = [];
  const execution: SandboxExecution = {};
  let visualizer: { template: string; data: unknown } | null = null;

  const fmt = (x: any) => {
    if (typeof x === "string") return x;
    if (x instanceof Error) return `${x.name}: ${x.message}`;
    try {
      return JSON.stringify(x);
    } catch {
      return String(x);
    }
  };
  const push = (level: string) => (...args: any[]) => logs.push({ level, text: args.map(fmt).join(" ") });
  const cons = { log: push("log"), info: push("info"), warn: push("warn"), error: push("error"), debug: push("log"), trace: push("log") };

  const resolve = (k: string): string | undefined => {
    for (const s of [scopes.local, scopes.iterationData, scopes.environment, scopes.collection, scopes.globals]) {
      if (has(s, k)) return s[k];
    }
    return undefined;
  };
  const scopeApi = (map: Record<string, string>, name?: string) => ({
    get: (k: string) => map[k],
    set: (k: string, v: any) => {
      map[String(k)] = toStr(v);
    },
    unset: (k: string) => {
      delete map[k];
    },
    has: (k: string) => has(map, k),
    toObject: () => ({ ...map }),
    toJSON: () => ({ ...map }),
    clear: () => {
      for (const k of Object.keys(map)) delete map[k];
    },
    replaceIn: (s: string) => replaceVars(s, (k) => map[k]),
    name,
  });

  // --- pm.request -------------------------------------------------------
  const req: any = input.request ? JSON.parse(JSON.stringify(input.request)) : {};
  if (!Array.isArray(req.headers)) req.headers = [];
  if (!Array.isArray(req.queryParams)) req.queryParams = [];
  if (!Array.isArray(req.pathVariables)) req.pathVariables = [];
  if (!req.body || typeof req.body !== "object") req.body = { mode: "none", raw: "", form: [], multipart: [] };
  if (!Array.isArray(req.body.form)) req.body.form = [];
  if (!Array.isArray(req.body.multipart)) req.body.multipart = [];
  if (typeof req.url !== "string") req.url = "";

  const setUrl = (u: string) => {
    req.url = String(u);
    req.queryParams = paramsFromUrl(req.url, req.queryParams);
  };
  const queryList = propertyList(
    () => req.queryParams,
    (rows) => {
      req.queryParams = rows;
      req.url = urlFromParams(req.url, rows);
    },
    false,
  );
  const headerList = propertyList(() => req.headers, (rows) => (req.headers = rows), true);
  const urlApi: any = {
    toString: () => req.url,
    getRaw: () => req.url,
    getHost: () => {
      const m = splitUrl(req.url).base.match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/:?#]*)/i);
      return m ? m[1] : "";
    },
    getPath: () => {
      const base = splitUrl(req.url).base.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
      return base.startsWith("/") ? base : `/${base.split("/").slice(1).join("/")}`;
    },
    getQueryString: () => splitUrl(req.url).query ?? "",
    update: (u: string) => setUrl(u),
    query: queryList,
    variables: propertyList(() => req.pathVariables, (rows) => (req.pathVariables = rows), false),
  };
  const bodyApi: any = {
    get mode() {
      const m = req.body.mode;
      if (["json", "text", "xml", "html", "javascript", "soap"].includes(m)) return "raw";
      if (m === "form") return "urlencoded";
      if (m === "multipart") return "formdata";
      if (m === "binary") return "file";
      if (m === "graphql") return "graphql";
      return undefined;
    },
    get raw() {
      return req.body.mode === "soap" ? req.body.soapEnvelope : req.body.raw;
    },
    set raw(v: string) {
      if (req.body.mode === "soap") req.body.soapEnvelope = toStr(v);
      else {
        req.body.raw = toStr(v);
        if (!["json", "text", "xml", "html", "javascript", "graphql"].includes(req.body.mode)) req.body.mode = "text";
      }
    },
    urlencoded: propertyList(() => req.body.form, (rows) => (req.body.form = rows), false),
    formdata: propertyList(
      () => req.body.multipart,
      (rows) => (req.body.multipart = rows),
      false,
      (r: any) => ({ key: r.key, value: r.value, type: r.kind || "text", disabled: !r.enabled }),
      (i: any) => ({ enabled: !i.disabled, key: String(i.key ?? ""), kind: i.type === "file" ? "file" : "text", value: toStr(i.value ?? i.src) }),
    ),
    get graphql() {
      return { query: req.body.raw, variables: req.body.graphqlVariables };
    },
    update(x: any) {
      if (typeof x === "string") {
        bodyApi.raw = x;
        return;
      }
      if (!x || typeof x !== "object") return;
      if (x.mode === "raw" || x.raw !== undefined) {
        const lang = x.options?.raw?.language;
        req.body.mode = lang === "json" ? "json" : lang === "xml" ? "xml" : lang === "html" ? "html" : lang === "javascript" ? "javascript" : req.body.mode === "json" ? "json" : "text";
        req.body.raw = toStr(x.raw);
      } else if (x.mode === "urlencoded") {
        req.body.mode = "form";
        req.body.form = (x.urlencoded || []).map((f: any) => ({ enabled: !f.disabled, key: String(f.key), value: toStr(f.value) }));
      } else if (x.mode === "formdata") {
        req.body.mode = "multipart";
        req.body.multipart = (x.formdata || []).map((f: any) => ({ enabled: !f.disabled, key: String(f.key), kind: "text", value: toStr(f.value) }));
      }
    },
    toString: () => bodyApi.raw ?? "",
    isEmpty: () => req.body.mode === "none" || !(bodyApi.raw ?? "").length,
  };
  const headerArgs = (a: any, b?: any) =>
    typeof a === "object" && a !== null ? { key: String(a.key ?? ""), value: toStr(a.value) } : { key: String(a), value: toStr(b) };
  const requestApi: any = {
    get url() {
      return urlApi;
    },
    set url(v: any) {
      setUrl(String(v));
    },
    get method() {
      return req.method;
    },
    set method(v: string) {
      req.method = String(v).toUpperCase();
    },
    get headers() {
      return headerList;
    },
    get body() {
      return bodyApi;
    },
    set body(v: any) {
      bodyApi.update(v);
    },
    get name() {
      return info.requestName;
    },
    get id() {
      return info.requestId;
    },
    addHeader: (a: any, b?: any) => headerList.add(headerArgs(a, b)),
    upsertHeader: (a: any, b?: any) => headerList.upsert(headerArgs(a, b)),
    setHeader: (a: any, b?: any) => headerList.upsert(headerArgs(a, b)),
    removeHeader: (k: any) => headerList.remove(typeof k === "object" && k ? k.key : k),
    addQueryParams: (p: any) => {
      const list = Array.isArray(p) ? p : typeof p === "string" ? [p] : [p];
      for (const x of list) {
        if (typeof x === "string") {
          const i = x.indexOf("=");
          queryList.add(i < 0 ? { key: x, value: "" } : { key: x.slice(0, i), value: x.slice(i + 1) });
        } else queryList.add(x);
      }
    },
    removeQueryParams: (k: any) => {
      for (const x of Array.isArray(k) ? k : [k]) queryList.remove(typeof x === "object" && x ? x.key : x);
    },
    setBody: (s: string, mode?: string) => {
      req.body.mode = mode || (req.body.mode === "json" ? "json" : "text");
      req.body.raw = toStr(s);
    },
  };

  const responseApi = input.response ? makeResponseApi(input.response) : undefined;

  // --- pm ---------------------------------------------------------------
  const registerTest = (name: string, fn?: () => any, skipped = false) => {
    const idx = tests.length;
    tests.push({ name: String(name), passed: true, ...(skipped ? { skipped: true } : {}) });
    if (skipped || typeof fn !== "function") return;
    try {
      const r = fn();
      if (r && typeof r.then === "function") {
        pending.push(
          Promise.resolve(r).then(
            () => {},
            (err) => {
              tests[idx] = { name: String(name), passed: false, error: errMsg(err) };
            },
          ),
        );
      }
    } catch (err) {
      tests[idx] = { name: String(name), passed: false, error: errMsg(err) };
    }
  };
  const test: any = (name: string, fn: () => any) => registerTest(name, fn);
  test.skip = (name: string) => registerTest(name, undefined, true);

  const sendRequest = (reqOrUrl: any, cb?: (err: any, res: any) => void) => {
    if (!host.sendRequest) {
      const e = new Error("pm.sendRequest isn't available here.");
      if (cb) cb(e, null);
      return Promise.reject(e);
    }
    let pulseReq: HttpRequest;
    try {
      pulseReq = toPulseRequest(reqOrUrl);
    } catch (e) {
      if (cb) cb(e, null);
      return Promise.reject(e);
    }
    logs.push({ level: "info", text: `pm.sendRequest → ${pulseReq.method} ${pulseReq.url}` });
    const p = host.sendRequest(pulseReq).then(makeResponseApi);
    const tracked = p.then(
      (res) => {
        if (cb) {
          try {
            cb(null, res);
          } catch (e) {
            logs.push({ level: "error", text: `Error in pm.sendRequest callback: ${errMsg(e)}` });
          }
        }
        return res;
      },
      (err) => {
        logs.push({ level: "error", text: `pm.sendRequest failed: ${errMsg(err)}` });
        if (cb) {
          try {
            cb(err, null);
          } catch (e) {
            logs.push({ level: "error", text: `Error in pm.sendRequest callback: ${errMsg(e)}` });
          }
        }
        throw err;
      },
    );
    pending.push(tracked.catch(() => {}));
    // Callback style reports errors through the callback; don't also leave an
    // unhandled rejection behind.
    return cb ? tracked.catch(() => undefined) : tracked;
  };

  // pm.cookies: the jar's cookies for this URL, plus any the response set.
  const jarCall = (op: CookieJarOp, cb: ((err: any, res?: any) => void) | undefined, map: (r: any) => any) => {
    if (!host.cookieJar) {
      const e = new Error("The cookie jar isn't available here.");
      if (typeof cb === "function") cb(e);
      return cb ? Promise.resolve(undefined) : Promise.reject(e);
    }
    const tracked = host.cookieJar(op).then(map).then(
      (res) => {
        if (typeof cb === "function") {
          try {
            cb(null, res);
          } catch (e) {
            logs.push({ level: "error", text: `Error in cookie jar callback: ${errMsg(e)}` });
          }
        }
        return res;
      },
      (err) => {
        if (typeof cb === "function") {
          try {
            cb(err);
          } catch (e) {
            logs.push({ level: "error", text: `Error in cookie jar callback: ${errMsg(e)}` });
          }
        }
        throw err;
      },
    );
    pending.push(tracked.catch(() => {}));
    return cb ? tracked.catch(() => undefined) : tracked;
  };
  const cookieJar = () => ({
    getAll: (url: string, cb?: any) =>
      jarCall({ action: "getAll", url: String(url) }, cb, (list: JarCookie[]) => (list ?? []).map(pmCookie)),
    get: (url: string, name: string, cb?: any) =>
      jarCall({ action: "getAll", url: String(url) }, cb, (list: JarCookie[]) => (list ?? []).find((c) => c.name === name)?.value),
    set: (url: string, nameOrCookie: any, valueOrCb?: any, cb?: any) => {
      const isObj = nameOrCookie && typeof nameOrCookie === "object";
      const cookie: JarCookie = isObj
        ? { ...nameOrCookie, name: String(nameOrCookie.name ?? nameOrCookie.key ?? ""), value: toStr(nameOrCookie.value) }
        : { name: String(nameOrCookie), value: typeof valueOrCb === "function" ? "" : toStr(valueOrCb) };
      const callback = isObj || typeof valueOrCb === "function" ? valueOrCb : cb;
      if (!cookie.name) {
        const e = new Error("pm.cookies.jar().set needs a cookie name.");
        if (typeof callback === "function") callback(e);
        return callback ? Promise.resolve(undefined) : Promise.reject(e);
      }
      return jarCall({ action: "set", url: String(url), setCookie: toSetCookie(cookie) }, callback, () => pmCookie(cookie));
    },
    unset: (url: string, name: string, cb?: any) =>
      jarCall({ action: "unset", url: String(url), name: String(name) }, cb, () => undefined),
    clear: (url: string, cb?: any) => jarCall({ action: "clear", url: String(url) }, cb, () => undefined),
  });
  const cookieItems: Record<string, unknown>[] = (() => {
    const byName = new Map<string, Record<string, unknown>>();
    for (const c of input.cookies ?? []) byName.set(c.name, pmCookie(c));
    for (const c of responseApi ? responseApi.cookies.all() : []) {
      byName.set(c.name, { path: "/", ...c, session: c.expires === undefined });
    }
    return [...byName.values()];
  })();
  const pmCookies = {
    get: (n: string) => cookieItems.find((c) => c.name === n)?.value,
    one: (n: string) => cookieItems.find((c) => c.name === n),
    has: (n: string, v?: string) => cookieItems.some((c) => c.name === n && (v === undefined || c.value === v)),
    toObject: () => Object.fromEntries(cookieItems.map((c) => [c.name, c.value])),
    all: () => cookieItems.slice(),
    count: () => cookieItems.length,
    idx: (i: number) => cookieItems[i],
    each: (fn: (c: any, i: number) => void) => cookieItems.forEach(fn),
    map: (fn: (c: any, i: number) => unknown) => cookieItems.map(fn),
    filter: (fn: (c: any, i: number) => boolean) => cookieItems.filter(fn),
    find: (fn: (c: any, i: number) => boolean) => cookieItems.find(fn),
    toJSON: () => cookieItems.slice(),
    jar: cookieJar,
  };

  const variables = {
    get: (k: string) => resolve(k),
    set: (k: string, v: any) => {
      scopes.local[String(k)] = toStr(v);
    },
    unset: (k: string) => {
      delete scopes.local[k];
    },
    has: (k: string) => resolve(k) !== undefined,
    toObject: () => ({ ...scopes.globals, ...scopes.collection, ...scopes.environment, ...scopes.iterationData, ...scopes.local }),
    replaceIn: (s: string) => replaceVars(s, resolve),
  };
  const iterationData = {
    get: (k: string) => scopes.iterationData[k],
    has: (k: string) => has(scopes.iterationData, k),
    toObject: () => ({ ...scopes.iterationData }),
    toJSON: () => ({ ...scopes.iterationData }),
  };
  const executionApi = {
    setNextRequest: (name: string | null) => {
      execution.nextRequest = name;
    },
    skipRequest: () => {
      execution.skip = true;
    },
  };
  const pm: any = {
    environment: scopeApi(scopes.environment, info.environmentName),
    globals: scopeApi(scopes.globals),
    collectionVariables: scopeApi(scopes.collection, info.collectionName),
    variables,
    iterationData,
    request: requestApi,
    response: responseApi,
    cookies: pmCookies,
    info: {
      eventName: input.phase === "pre" ? "prerequest" : "test",
      iteration: info.iteration ?? 0,
      iterationCount: info.iterationCount ?? 1,
      requestName: info.requestName ?? "",
      requestId: info.requestId ?? "",
    },
    expect,
    test,
    sendRequest,
    execution: executionApi,
    setNextRequest: executionApi.setNextRequest,
    visualizer: {
      set: (template: string, data?: unknown) => {
        visualizer = { template: String(template), data: data ?? null };
      },
      clear: () => {
        visualizer = null;
      },
    },
  };

  // `ajv` / `tv4` shims over the built-in validator.
  class Ajv {
    errors: any[] | null = null;
    constructor(_opts?: unknown) {}
    compile(schema: any) {
      const fn: any = (data: any) => {
        const r = validateJsonSchema(schema, data);
        fn.errors = r.valid ? null : r.errors.map((e) => ({ instancePath: e.path, dataPath: e.path, message: e.message }));
        return r.valid;
      };
      fn.errors = null;
      return fn;
    }
    validate(schema: any, data: any) {
      const v = this.compile(schema);
      const ok = v(data);
      this.errors = v.errors;
      return ok;
    }
    addFormat() {
      return this;
    }
    addSchema() {
      return this;
    }
  }
  const tv4: any = {
    error: null,
    errors: [],
    validate(data: any, schema: any) {
      const r = validateJsonSchema(schema, data);
      tv4.errors = r.errors.map((e) => ({ message: e.message, dataPath: e.path }));
      tv4.error = tv4.errors[0] ?? null;
      return r.valid;
    },
    validateResult(data: any, schema: any) {
      const valid = tv4.validate(data, schema);
      return { valid, error: tv4.error, missing: [] };
    },
  };
  const xml2js = {
    parseString(xml: string, optsOrCb: any, maybeCb?: any) {
      const cb = typeof optsOrCb === "function" ? optsOrCb : maybeCb;
      const opts: Xml2JsOptions = typeof optsOrCb === "object" && optsOrCb ? optsOrCb : {};
      let out: unknown, err: unknown = null;
      try {
        out = xmlToJs(xml, opts);
      } catch (e) {
        err = e;
      }
      if (typeof cb === "function") cb(err, out);
      else if (err) throw err;
      return out;
    },
    parseStringPromise: (xml: string, opts?: Xml2JsOptions) => Promise.resolve().then(() => xmlToJs(xml, opts)),
  };
  const querystring = {
    parse: (s: string) => {
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of new URLSearchParams(String(s))) {
        const cur = out[k];
        out[k] = cur === undefined ? v : Array.isArray(cur) ? [...cur, v] : [cur, v];
      }
      return out;
    },
    stringify: (o: Record<string, unknown>) =>
      Object.entries(o ?? {})
        .flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${encodeURIComponent(k)}=${encodeURIComponent(String(x ?? ""))}`))
        .join("&"),
    escape: encodeURIComponent,
    unescape: decodeURIComponent,
  };
  const deepEq = (a: unknown, b: unknown) => lodash.isEqual(a, b);
  const assertFail = (msg: string | undefined, fallback: string) => {
    throw new Error(msg || fallback);
  };
  const assert: any = (v: unknown, msg?: string) => v || assertFail(msg, `${String(v)} == true`);
  Object.assign(assert, {
    ok: assert,
    equal: (a: unknown, b: unknown, m?: string) => a == b || assertFail(m, `${String(a)} == ${String(b)}`),
    notEqual: (a: unknown, b: unknown, m?: string) => a != b || assertFail(m, `${String(a)} != ${String(b)}`),
    strictEqual: (a: unknown, b: unknown, m?: string) => a === b || assertFail(m, `${String(a)} === ${String(b)}`),
    notStrictEqual: (a: unknown, b: unknown, m?: string) => a !== b || assertFail(m, `${String(a)} !== ${String(b)}`),
    deepEqual: (a: unknown, b: unknown, m?: string) => deepEq(a, b) || assertFail(m, "values are not deeply equal"),
    deepStrictEqual: (a: unknown, b: unknown, m?: string) => deepEq(a, b) || assertFail(m, "values are not deeply equal"),
    notDeepEqual: (a: unknown, b: unknown, m?: string) => !deepEq(a, b) || assertFail(m, "values are deeply equal"),
    fail: (m?: string) => assertFail(m, "Failed"),
  });
  const modules: Record<string, any> = {
    "crypto-js": CryptoJS,
    chai: { expect, assert },
    uuid: { v4: uuid4 },
    ajv: Ajv,
    tv4,
    lodash,
    moment,
    buffer: { Buffer },
    xml2js,
    "csv-parse/lib/sync": parseCsv,
    "csv-parse/sync": { parse: parseCsv },
    url: { URL, URLSearchParams, parse: (s: string) => new URL(s) },
    querystring,
    assert,
    atob: (s: string) => atob(s),
    btoa: (s: string) => btoa(s),
    util: {
      format: (...a: unknown[]) => a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "),
      inspect: (o: unknown) => JSON.stringify(o, null, 2),
      isArray: Array.isArray,
    },
  };
  const unsupported: Record<string, string> = {
    cheerio: "cheerio isn't available in Pulse. For XML or XHTML use xml2Json(pm.response.text()); for HTML, a regular expression.",
    "postman-collection": "postman-collection isn't available in Pulse; use pm.request / pm.response instead.",
  };
  const requireShim = (name: string) => {
    if (has(modules, name)) return modules[name];
    if (has(unsupported, name)) throw new Error(unsupported[name]);
    throw new Error(`Cannot find module '${name}'. Available in Pulse: ${Object.keys(modules).join(", ")}.`);
  };

  // Legacy (pre-pm) sandbox globals, still common in older collections.
  const legacyTests: Record<string, any> = {};
  const legacyHeaders: Record<string, string> = {};
  if (input.response) for (const h of input.response.headers ?? []) legacyHeaders[h.key] = h.value;
  const postman = {
    setEnvironmentVariable: (k: string, v: any) => pm.environment.set(k, v),
    getEnvironmentVariable: (k: string) => pm.environment.get(k),
    clearEnvironmentVariable: (k: string) => pm.environment.unset(k),
    clearEnvironmentVariables: () => pm.environment.clear(),
    setGlobalVariable: (k: string, v: any) => pm.globals.set(k, v),
    getGlobalVariable: (k: string) => pm.globals.get(k),
    clearGlobalVariable: (k: string) => pm.globals.unset(k),
    clearGlobalVariables: () => pm.globals.clear(),
    getResponseHeader: (k: string) => responseApi?.headers.get(k),
    getResponseCookie: (k: string) => (responseApi?.cookies.has(k) ? { name: k, value: responseApi.cookies.get(k) } : undefined),
    setNextRequest: executionApi.setNextRequest,
  };
  const legacyRequest = {
    url: req.url,
    method: req.method,
    headers: Object.fromEntries((req.headers as KeyValue[]).filter((h) => h.enabled).map((h) => [h.key, h.value])),
    data: req.body.mode === "form" ? Object.fromEntries((req.body.form as KeyValue[]).map((f) => [f.key, f.value])) : req.body.raw,
    name: info.requestName,
    id: info.requestId,
  };

  let error: string | null = null;
  let mainPromise: Promise<unknown> | undefined;
  try {
    // An async wrapper so top-level `await` works and the script yields a
    // promise we can wait on. A syntax error is caught here, at construction.
    const params = [
      "pm", "console", "expect", "require", "CryptoJS", "postman", "tests", "request", "responseBody",
      "responseCode", "responseHeaders", "responseTime", "environment", "globals", "data", "iteration",
      "tv4", "Ajv", "_", "xml2Json", "Buffer", "cheerio",
    ];
    // eslint-disable-next-line no-new-func
    const f = new Function(...params, `return (async function(){\n${input.code}\n})();`);
    mainPromise = f(
      pm,
      cons,
      expect,
      requireShim,
      CryptoJS,
      postman,
      legacyTests,
      legacyRequest,
      input.response ? input.response.body ?? "" : undefined,
      input.response ? { code: input.response.status, name: input.response.statusText, detail: input.response.statusText } : undefined,
      input.response ? legacyHeaders : undefined,
      input.response?.timings ? input.response.timings.totalMs : undefined,
      { ...scopes.environment },
      { ...scopes.globals },
      { ...scopes.iterationData },
      info.iteration ?? 0,
      tv4,
      Ajv,
      lodash,
      xml2Json,
      Buffer,
      // Referencing the cheerio global explains what to use instead.
      new Proxy({}, { get: () => () => { throw new Error(unsupported.cheerio); } }),
    );
  } catch (err) {
    error = errMsg(err);
  }

  return Promise.resolve(mainPromise)
    .catch((err) => {
      if (!error) error = errMsg(err);
    })
    .then(() => Promise.all(pending.map((p) => Promise.resolve(p).catch(() => {}))))
    .then(() => {
      // Legacy `tests["name"] = bool` assignments become test results.
      for (const [name, v] of Object.entries(legacyTests)) {
        tests.push(v ? { name, passed: true } : { name, passed: false, error: "assertion was false" });
      }
      return { request: req, scopes, tests, logs, error, execution, visualizer };
    });
}
