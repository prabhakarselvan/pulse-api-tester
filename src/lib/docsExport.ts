// Collection documentation as one standalone HTML file (Postman's published
// docs, kept local). Credentials are stripped first; descriptions render
// through the safe Markdown renderer.

import type { Auth, Collection, CollectionItem, HttpRequest, KeyValue } from "./types";
import { renderMarkdown } from "./markdown";
import { toCurl } from "./codegen";
import { redactCollection } from "./secrets";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const AUTH_LABEL: Record<string, string> = {
  none: "No auth",
  inherit: "Inherits auth from its parent",
  bearer: "Bearer token",
  basic: "Basic auth",
  digest: "Digest auth",
  apikey: "API key",
  oauth2: "OAuth 2.0",
  awsv4: "AWS Signature v4",
  ntlm: "NTLM",
  jwt: "JWT bearer",
  oauth1: "OAuth 1.0",
  hawk: "Hawk",
  edgegrid: "Akamai EdgeGrid",
  asap: "ASAP (Atlassian)",
};

function authLine(a: Auth | undefined): string {
  if (!a) return "";
  const base = AUTH_LABEL[a.kind] ?? a.kind;
  if (a.kind === "apikey") return `${base} — sent as ${a.apiKeyIn === "query" ? "query parameter" : "header"} <code>${esc(a.apiKeyName || "(unnamed)")}</code>`;
  if (a.kind === "oauth2") return `${base} — ${esc(a.grantType.replace(/_/g, " "))}${a.tokenUrl ? `, token URL <code>${esc(a.tokenUrl)}</code>` : ""}`;
  if (a.kind === "awsv4") return `${base} — ${esc(a.awsService || "service")} in ${esc(a.awsRegion || "region")}`;
  return base;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "item";

function table(rows: KeyValue[] | undefined, heads = ["Key", "Value", "Description"]): string {
  const live = (rows ?? []).filter((r) => r.key && r.enabled !== false);
  if (!live.length) return "";
  return `<table><thead><tr>${heads.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${live
    .map((r) => `<tr><td><code>${esc(r.key)}</code></td><td><code>${r.secret ? "<em>secret</em>" : esc(r.value)}</code></td><td>${esc(r.description ?? "")}</td></tr>`)
    .join("")}</tbody></table>`;
}

const MAX_BODY = 20_000;
const clip = (s: string) => (s.length > MAX_BODY ? `${s.slice(0, MAX_BODY)}\n… (${s.length - MAX_BODY} more characters)` : s);

function pretty(s: string): string {
  const t = s.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.stringify(JSON.parse(t), null, 2);
    } catch {
      /* not JSON */
    }
  }
  return s;
}

function bodyBlock(req: HttpRequest): string {
  const b = req.body;
  if (!b || b.mode === "none") return "";
  let inner = "";
  if (b.mode === "form") inner = table(b.form);
  else if (b.mode === "multipart")
    inner = table(
      b.multipart.map((f) => ({ enabled: f.enabled, key: f.key, value: f.kind === "file" ? `(file) ${f.value.split(/[\\/]/).pop() ?? ""}` : f.value, description: f.description })),
    );
  else if (b.mode === "graphql")
    inner = `<pre><code>${esc(clip(b.raw))}</code></pre>${b.graphqlVariables.trim() ? `<div class="label">Variables</div><pre><code>${esc(clip(pretty(b.graphqlVariables)))}</code></pre>` : ""}`;
  else if (b.mode === "binary") inner = `<p class="muted">Binary file: <code>${esc(b.binaryPath.split(/[\\/]/).pop() ?? "")}</code></p>`;
  else if (b.mode === "soap") inner = `<pre><code>${esc(clip(b.soapEnvelope))}</code></pre>`;
  else inner = `<pre><code>${esc(clip(b.mode === "json" ? pretty(b.raw) : b.raw))}</code></pre>`;
  return `<h4>Body <span class="tag">${esc(b.mode)}</span></h4>${inner}`;
}

function requestSection(it: CollectionItem, crumbs: string[], id: string): string {
  const req = it.request!;
  const method = (req.mode === "ws" ? "WS" : req.mode === "sse" ? "SSE" : req.mode === "socketio" ? "IO" : req.method).toUpperCase();
  const examples = (it.examples ?? [])
    .map(
      (ex) =>
        `<details><summary><span class="status s${String(ex.status)[0]}">${ex.status}</span> ${esc(ex.name)}</summary>${table(ex.headers, ["Header", "Value", ""])}${ex.body ? `<pre><code>${esc(clip(pretty(ex.body)))}</code></pre>` : ""}</details>`,
    )
    .join("");
  let curl = "";
  if (!req.mode || req.mode === "http") {
    try {
      curl = toCurl(req);
    } catch {
      curl = "";
    }
  }
  return `<section class="req" id="${id}">
  <div class="crumbs">${crumbs.map(esc).join(" / ")}</div>
  <h3><span class="m m-${esc(method.toLowerCase())}">${esc(method)}</span>${esc(it.name || "(unnamed request)")}</h3>
  <div class="url"><code>${esc(req.url)}</code></div>
  ${req.description?.trim() ? `<div class="md">${renderMarkdown(req.description)}</div>` : ""}
  ${req.auth && req.auth.kind !== "none" ? `<p class="auth">${authLine(req.auth)}</p>` : ""}
  ${(req.pathVariables ?? []).length ? `<h4>Path variables</h4>${table(req.pathVariables)}` : ""}
  ${req.queryParams.some((p) => p.key && p.enabled) ? `<h4>Query parameters</h4>${table(req.queryParams)}` : ""}
  ${req.headers.some((h) => h.key && h.enabled) ? `<h4>Headers</h4>${table(req.headers)}` : ""}
  ${bodyBlock(req)}
  ${curl ? `<h4>Example request</h4><pre><code>${esc(curl)}</code></pre>` : ""}
  ${examples ? `<h4>Example responses</h4>${examples}` : ""}
</section>`;
}

export function collectionDocsHtml(source: Collection, generatedAt = new Date()): string {
  const col = redactCollection(source);
  const used = new Set<string>();
  const uid = (base: string) => {
    let id = slug(base);
    for (let n = 2; used.has(id); n++) id = `${slug(base)}-${n}`;
    used.add(id);
    return id;
  };
  const nav: string[] = [];
  const body: string[] = [];
  let count = 0;
  const walk = (items: CollectionItem[], crumbs: string[], depth: number) => {
    for (const it of items) {
      if (it.kind === "folder") {
        const id = uid(`folder-${[...crumbs, it.name].join("-")}`);
        nav.push(`<li class="d${Math.min(depth, 4)} folder"><a href="#${id}">${esc(it.name || "(folder)")}</a></li>`);
        body.push(
          `<section class="folder" id="${id}"><h2>${esc(it.name || "(folder)")}</h2>${it.description?.trim() ? `<div class="md">${renderMarkdown(it.description)}</div>` : ""}${it.auth && it.auth.kind !== "inherit" && it.auth.kind !== "none" ? `<p class="auth">${authLine(it.auth)}</p>` : ""}</section>`,
        );
        walk(it.children ?? [], [...crumbs, it.name], depth + 1);
      } else if (it.request) {
        count++;
        const id = uid([...crumbs, it.name].join("-"));
        const m = (it.request.mode === "ws" ? "WS" : it.request.mode === "sse" ? "SSE" : it.request.mode === "socketio" ? "IO" : it.request.method).toUpperCase();
        nav.push(`<li class="d${Math.min(depth, 4)}"><a href="#${id}"><span class="m m-${esc(m.toLowerCase())}">${esc(m)}</span>${esc(it.name || "(unnamed)")}</a></li>`);
        body.push(requestSection(it, crumbs, id));
      }
    }
  };
  walk(col.items, [], 0);
  const vars = table(col.variables, ["Variable", "Initial value", "Description"]);
  const date = generatedAt.toISOString().slice(0, 10);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Pulse">
<title>${esc(col.name)} — API documentation</title>
<style>
:root{--bg:#fbfbfd;--panel:#fff;--ink:#1d2330;--muted:#636b7c;--line:#e3e6ee;--code:#f3f4f8;--accent:#4f46e5;--get:#0f9f6e;--post:#c27c0e;--put:#2563eb;--patch:#7c3aed;--delete:#dc2646;--other:#64748b}
@media (prefers-color-scheme:dark){:root{--bg:#0d1017;--panel:#131824;--ink:#e6e9f0;--muted:#98a0b3;--line:#252c3b;--code:#1a2030;--accent:#8b85ff;--get:#34d399;--post:#fbbf24;--put:#60a5fa;--patch:#a78bfa;--delete:#fb7185}}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
.wrap{display:grid;grid-template-columns:minmax(220px,280px) 1fr;min-height:100vh}
nav{position:sticky;top:0;height:100vh;overflow:auto;border-right:1px solid var(--line);background:var(--panel);padding:20px 12px}
nav .title{font-weight:650;font-size:15px;margin:0 8px 2px}nav .sub{color:var(--muted);font-size:12px;margin:0 8px 14px}
nav ul{list-style:none;margin:0;padding:0}nav li a{display:flex;gap:8px;align-items:baseline;padding:4px 8px;border-radius:6px;color:inherit;text-decoration:none;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
nav li a:hover{background:var(--code)}nav li.folder a{font-weight:600;margin-top:6px}
nav .d1{padding-left:12px}nav .d2{padding-left:24px}nav .d3{padding-left:36px}nav .d4{padding-left:48px}
main{padding:32px 40px 80px;max-width:980px;min-width:0}
h1{font-size:28px;margin:0 0 6px;text-wrap:balance}h2{font-size:20px;margin:40px 0 8px;padding-top:8px;border-top:1px solid var(--line)}
h3{font-size:17px;margin:6px 0;display:flex;gap:10px;align-items:center}h4{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:18px 0 6px}
.meta{color:var(--muted);font-size:13px}.muted{color:var(--muted)}
.req{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin:18px 0}
.crumbs{font-size:12px;color:var(--muted)}.url code{display:block;overflow-x:auto;white-space:pre;padding:8px 10px;background:var(--code);border-radius:8px;font-size:13px}
.m{display:inline-block;min-width:44px;font:700 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--other)}
.m-get{color:var(--get)}.m-post{color:var(--post)}.m-put{color:var(--put)}.m-patch{color:var(--patch)}.m-delete{color:var(--delete)}
h3 .m{font-size:12px;padding:4px 6px;border-radius:6px;background:var(--code);text-align:center}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
pre{background:var(--code);border-radius:8px;padding:10px 12px;overflow-x:auto;margin:6px 0}
:not(pre)>code{background:var(--code);padding:1px 5px;border-radius:4px}
table{width:100%;border-collapse:collapse;font-size:13px;margin:4px 0;display:block;overflow-x:auto}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:600;font-size:12px}
td code{background:none;padding:0;word-break:break-all}
.auth{font-size:13px;color:var(--muted);margin:8px 0}.tag{font-weight:500;text-transform:none;letter-spacing:0;background:var(--code);padding:1px 6px;border-radius:4px}
details{border:1px solid var(--line);border-radius:8px;padding:6px 10px;margin:6px 0}summary{cursor:pointer;font-size:13px}
.status{font:700 12px ui-monospace,monospace;margin-right:6px}.s2{color:var(--get)}.s3{color:var(--put)}.s4{color:var(--post)}.s5{color:var(--delete)}
.md{max-width:70ch}.md a{color:var(--accent)}
a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
@media (max-width:760px){.wrap{display:block}nav{position:static;height:auto;border-right:0;border-bottom:1px solid var(--line)}main{padding:20px 16px 60px}}
</style>
</head>
<body>
<div class="wrap">
<nav aria-label="Requests"><p class="title">${esc(col.name)}</p><p class="sub">${count} request${count === 1 ? "" : "s"}</p><ul>${nav.join("")}</ul></nav>
<main>
<h1>${esc(col.name)}</h1>
<p class="meta">API documentation · generated ${date} with Pulse · credentials removed</p>
${col.description?.trim() ? `<div class="md">${renderMarkdown(col.description)}</div>` : ""}
${col.auth && col.auth.kind !== "none" && col.auth.kind !== "inherit" ? `<p class="auth">Authorization for the whole collection: ${authLine(col.auth)}</p>` : ""}
${vars ? `<h4>Variables</h4>${vars}` : ""}
${body.join("\n")}
</main>
</div>
</body>
</html>
`;
}
