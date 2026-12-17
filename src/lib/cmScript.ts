// Autocomplete for pre-request / post-response scripts: the `pm` API (with
// snippet placeholders), chai-style assertion chains, variable names inside
// pm.*.get("…"), and the globals Pulse's sandbox provides.

import { snippetCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import type { VarIndex } from "./varIndex";

interface Api {
  d?: string; // shown next to the label
  t?: "function" | "property" | "namespace" | "variable";
  s?: string; // snippet template for functions, e.g. get("${name}")
  m?: Record<string, Api>;
}

const fn = (s: string, d?: string): Api => ({ t: "function", s, d });
const prop = (d?: string): Api => ({ t: "property", d });
const ns = (m: Record<string, Api>, d?: string): Api => ({ t: "namespace", m, d });

const scope = (what: string): Api =>
  ns(
    {
      get: fn('get("${name}")', `Value from ${what}`),
      set: fn('set("${name}", ${value})', `Set in ${what}`),
      unset: fn('unset("${name}")', `Remove from ${what}`),
      has: fn('has("${name}")', "true if defined"),
      clear: fn("clear()", `Remove every variable in ${what}`),
      toObject: fn("toObject()", "All as a plain object"),
      replaceIn: fn('replaceIn("${text}")', "Resolve {{vars}} in a string"),
      name: prop("Name of the scope"),
    },
    what,
  );

const propertyList = (what: string): Api =>
  ns({
    get: fn('get("${name}")', `A ${what} value`),
    has: fn('has("${name}")', `true if the ${what} exists`),
    add: fn('add({ key: "${key}", value: "${value}" })', `Add a ${what}`),
    upsert: fn('upsert({ key: "${key}", value: "${value}" })', `Add or replace a ${what}`),
    remove: fn('remove("${name}")', `Remove a ${what}`),
    toObject: fn("toObject()", "As a plain object"),
    each: fn("each((item) => {\n\t${}\n})", "Loop over every item"),
    all: fn("all()", "Every item"),
    count: fn("count()", "How many"),
  });

const STATUS_BE = ["ok", "success", "accepted", "badRequest", "unauthorized", "forbidden", "notFound", "rateLimited", "serverError", "clientError", "error", "info", "redirection", "json", "html", "xml", "withBody"];
const responseTo = (): Api => {
  const have = ns({
    status: fn("status(${200})", "Status code or reason"),
    header: fn('header("${Content-Type}")', "Header present (optionally with a value)"),
    body: fn('body("${text}")', "Body equals / matches"),
    jsonBody: fn('jsonBody("${path}")', "JSON body has a path (and value)"),
    jsonSchema: fn("jsonSchema(${schema})", "Body matches a JSON Schema"),
  });
  const be = ns(Object.fromEntries(STATUS_BE.map((k) => [k, prop(`Response is ${k}`)])));
  return ns({ have, be, not: ns({ have, be }) });
};

const PM: Api = ns({
  environment: scope("the active environment"),
  globals: scope("globals"),
  collectionVariables: scope("the collection"),
  variables: ns(
    {
      get: fn('get("${name}")', "Resolve across every scope"),
      set: fn('set("${name}", ${value})', "Set for this run only"),
      has: fn('has("${name}")', "true if it resolves"),
      unset: fn('unset("${name}")', "Remove a local variable"),
      toObject: fn("toObject()", "Every variable, resolved"),
      replaceIn: fn('replaceIn("${text}")', "Resolve {{vars}} in a string"),
    },
    "All scopes, narrowest wins",
  ),
  iterationData: ns({ get: fn('get("${name}")', "Value from the data file row"), has: fn('has("${name}")'), toObject: fn("toObject()") }),
  request: ns({
    url: ns({
      toString: fn("toString()", "The URL as text"),
      getHost: fn("getHost()"),
      getPath: fn("getPath()"),
      getQueryString: fn("getQueryString()"),
      query: propertyList("query param"),
      update: fn('update("${url}")', "Replace the URL"),
    }),
    method: prop("HTTP method"),
    headers: propertyList("header"),
    body: ns({ mode: prop("Body type"), raw: prop("Raw body text"), update: fn('update(${body})', "Replace the body"), toString: fn("toString()") }),
    auth: prop("Auth settings"),
    addHeader: fn('addHeader({ key: "${key}", value: "${value}" })'),
    removeHeader: fn('removeHeader("${name}")'),
    setHeader: fn('setHeader("${name}", "${value}")', "Add or replace a header"),
  }),
  response: ns({
    code: prop("Status code, e.g. 200"),
    status: prop('Status text, e.g. "OK"'),
    reason: fn("reason()", "Status text"),
    headers: propertyList("header"),
    responseTime: prop("Milliseconds"),
    responseSize: prop("Bytes"),
    json: fn("json()", "Body parsed as JSON"),
    text: fn("text()", "Body as text"),
    size: fn("size()", "Body and header sizes"),
    cookies: ns({ get: fn('get("${name}")'), has: fn('has("${name}")'), toObject: fn("toObject()") }),
    to: responseTo(),
  }),
  cookies: ns({
    get: fn('get("${name}")', "Cookie value for this URL"),
    has: fn('has("${name}")'),
    toObject: fn("toObject()"),
    all: fn("all()"),
    jar: fn("jar()", "Read and change the cookie jar"),
  }),
  info: ns({
    eventName: prop('"prerequest" or "test"'),
    iteration: prop("Runner iteration (0-based)"),
    iterationCount: prop("Total iterations"),
    requestName: prop("This request's name"),
    requestId: prop("This request's id"),
  }),
  test: fn('test("${name}", function () {\n\t${}\n});', "Define a test"),
  expect: fn("expect(${value})", "Start an assertion"),
  sendRequest: fn('sendRequest("${url}", function (err, res) {\n\t${}\n});', "Send another request"),
  execution: ns({
    setNextRequest: fn('setNextRequest("${request name}")', "Runner: jump to a request (null stops)"),
    skipRequest: fn("skipRequest()", "Pre-request: don't send this request"),
  }),
  setNextRequest: fn('setNextRequest("${request name}")', "Runner: jump to a request"),
  visualizer: ns({ set: fn("set(`${template}`, ${data})", "Render a Handlebars template"), clear: fn("clear()") }),
});

const ROOT: Record<string, Api> = {
  pm: { ...PM, d: "Postman-compatible API" },
  console: ns({ log: fn("log(${})"), info: fn("info(${})"), warn: fn("warn(${})"), error: fn("error(${})") }, "Logs to the Console"),
  JSON: ns({ parse: fn("parse(${text})"), stringify: fn("stringify(${value}, null, 2)") }),
  CryptoJS: ns(
    {
      MD5: fn("MD5(${text}).toString()"),
      SHA1: fn("SHA1(${text}).toString()"),
      SHA256: fn("SHA256(${text}).toString()"),
      SHA512: fn("SHA512(${text}).toString()"),
      HmacSHA256: fn("HmacSHA256(${text}, ${key}).toString()"),
      HmacSHA1: fn("HmacSHA1(${text}, ${key}).toString()"),
      AES: ns({ encrypt: fn("encrypt(${text}, ${key}).toString()"), decrypt: fn("decrypt(${cipher}, ${key}).toString(CryptoJS.enc.Utf8)") }),
      enc: ns({ Base64: ns({ stringify: fn("stringify(${words})"), parse: fn("parse(${text})") }), Utf8: ns({ parse: fn("parse(${text})") }), Hex: ns({}) }),
    },
    "crypto-js",
  ),
  require: fn('require("${lodash}")', "lodash, moment, crypto-js, uuid, ajv, tv4, chai, xml2js, buffer, csv-parse/lib/sync"),
  xml2Json: fn("xml2Json(${pm.response.text()})", "XML to a JSON object"),
  _: { t: "variable", d: "lodash" },
  Buffer: ns({ from: fn('from(${text}).toString("base64")') }, "Node Buffer"),
  atob: fn("atob(${base64})", "Decode base64"),
  btoa: fn("btoa(${text})", "Encode base64"),
};

const CHAI_WORDS = ["to", "be", "been", "is", "that", "which", "and", "has", "have", "with", "at", "of", "same", "but", "does", "still", "not", "deep", "nested", "own", "ordered", "any", "all"];
const CHAI_ASSERT: Record<string, Api> = {
  equal: fn("equal(${value})"),
  eql: fn("eql(${value})", "Deep equality"),
  include: fn("include(${value})"),
  property: fn('property("${name}")'),
  a: fn('a("${type}")', "Type check"),
  an: fn('an("${type}")', "Type check"),
  lengthOf: fn("lengthOf(${n})"),
  match: fn("match(/${regex}/)"),
  oneOf: fn("oneOf([${values}])"),
  above: fn("above(${n})"),
  below: fn("below(${n})"),
  least: fn("least(${n})"),
  most: fn("most(${n})"),
  within: fn("within(${min}, ${max})"),
  keys: fn('keys("${key}")'),
  string: fn('string("${text}")'),
  members: fn("members([${values}])"),
  ok: prop("Truthy"),
  true: prop(),
  false: prop(),
  null: prop(),
  undefined: prop(),
  exist: prop("Not null or undefined"),
  empty: prop(),
  NaN: prop(),
  status: fn("status(${200})", "Response status"),
  header: fn('header("${name}")', "Response header"),
  jsonSchema: fn("jsonSchema(${schema})"),
  ...Object.fromEntries(CHAI_WORDS.map((w) => [w, prop("chain")])),
};

function toCompletions(members: Record<string, Api>): Completion[] {
  return Object.entries(members).map(([label, a]) => {
    const base = { label, detail: a.d, type: a.t === "namespace" ? "namespace" : a.t ?? "property" };
    return a.s ? snippetCompletion(a.s, base) : base;
  });
}

function walk(path: string[]): Api | undefined {
  let node: Api | undefined = ROOT[path[0]];
  for (const seg of path.slice(1)) node = node?.m?.[seg];
  return node;
}

/** The completion source for script editors. */
export function scriptCompletionSource(getIndex: () => VarIndex | undefined) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const line = ctx.state.doc.lineAt(ctx.pos);
    const before = line.text.slice(0, ctx.pos - line.from);

    // Variable names inside pm.<scope>.get("…") and friends.
    const str = /pm\.(?:environment|globals|collectionVariables|variables|iterationData)\.(?:get|set|unset|has)\(\s*["'`]([^"'`]*)$/.exec(before);
    if (str) {
      const names = getIndex()?.names ?? [];
      return { from: ctx.pos - str[1].length, options: names.map((n) => ({ label: n, type: "variable" })), validFor: /^[^"'`]*$/ };
    }
    // Inside other strings and line comments, stay quiet: once complete string
    // literals are removed, a leftover quote means an open string.
    const code = before.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "");
    if (/["'`]/.test(code) || code.includes("//")) return null;

    // Assertion chains: pm.expect(x).to.be.… / pm.response.to.have.…
    const chain = /\.(?:to|be|been|is|that|which|and|has|have|with|at|of|same|but|does|still|not|deep|nested|own|ordered|any|all)\.([\w$]*)$/.exec(before);
    const dotted = /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.([\w$]*)$/.exec(before);
    if (dotted) {
      const node = walk(dotted[1].split("."));
      if (node?.m) return { from: ctx.pos - dotted[2].length, options: toCompletions(node.m), validFor: /^[\w$]*$/ };
    }
    if (chain) return { from: ctx.pos - chain[1].length, options: toCompletions(CHAI_ASSERT), validFor: /^[\w$]*$/ };
    if (dotted) return null;

    const word = ctx.matchBefore(/[A-Za-z_$][\w$]*$/);
    if (!word && !ctx.explicit) return null;
    return { from: word ? word.from : ctx.pos, options: toCompletions(ROOT), validFor: /^[\w$]*$/ };
  };
}
