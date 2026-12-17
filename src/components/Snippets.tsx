import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Search } from "lucide-react";
import type { EditorView } from "@codemirror/view";
import { cx } from "./ui";

export type ScriptPhase = "pre" | "post";

interface Snippet {
  label: string;
  code: string;
  /** Which editors offer it (default: both). */
  phase?: ScriptPhase;
}

const VARIABLES: Snippet[] = [
  { label: "Get an environment variable", code: `pm.environment.get("variable_key");` },
  { label: "Get a collection variable", code: `pm.collectionVariables.get("variable_key");` },
  { label: "Get a global variable", code: `pm.globals.get("variable_key");` },
  { label: "Get a variable (any scope)", code: `pm.variables.get("variable_key");` },
  { label: "Set an environment variable", code: `pm.environment.set("variable_key", "variable_value");` },
  { label: "Set a collection variable", code: `pm.collectionVariables.set("variable_key", "variable_value");` },
  { label: "Set a global variable", code: `pm.globals.set("variable_key", "variable_value");` },
  { label: "Clear an environment variable", code: `pm.environment.unset("variable_key");` },
  { label: "Clear a collection variable", code: `pm.collectionVariables.unset("variable_key");` },
  { label: "Clear a global variable", code: `pm.globals.unset("variable_key");` },
  {
    label: "Save a value from the response",
    phase: "post",
    code: `const json = pm.response.json();\npm.environment.set("id", json.id);`,
  },
];

const TESTS: Snippet[] = [
  { label: "Status code is 200", code: `pm.test("Status code is 200", function () {\n  pm.response.to.have.status(200);\n});` },
  {
    label: "Successful POST (201 or 202)",
    code: `pm.test("Successful POST request", function () {\n  pm.expect(pm.response.code).to.be.oneOf([201, 202]);\n});`,
  },
  {
    label: "Status name has string",
    code: `pm.test("Status code name has string", function () {\n  pm.response.to.have.status("Created");\n});`,
  },
  {
    label: "Body contains string",
    code: `pm.test("Body matches string", function () {\n  pm.expect(pm.response.text()).to.include("string_you_want_to_search");\n});`,
  },
  {
    label: "JSON value check",
    code: `pm.test("JSON value is correct", function () {\n  const jsonData = pm.response.json();\n  pm.expect(jsonData.value).to.eql(100);\n});`,
  },
  {
    label: "Body equals string",
    code: `pm.test("Body is correct", function () {\n  pm.response.to.have.body("response_body_string");\n});`,
  },
  {
    label: "Content-Type header present",
    code: `pm.test("Content-Type is present", function () {\n  pm.response.to.have.header("Content-Type");\n});`,
  },
  {
    label: "Response time under 200 ms",
    code: `pm.test("Response time is less than 200ms", function () {\n  pm.expect(pm.response.responseTime).to.be.below(200);\n});`,
  },
  {
    label: "Matches a JSON Schema",
    code: `const schema = {\n  type: "object",\n  required: ["id"],\n  properties: {\n    id: { type: "number" },\n  },\n};\n\npm.test("Schema is valid", function () {\n  pm.response.to.have.jsonSchema(schema);\n});`,
  },
  {
    label: "Every array item has a field",
    code: `pm.test("Every item has an id", function () {\n  const items = pm.response.json();\n  pm.expect(items).to.be.an("array");\n  items.forEach((item) => pm.expect(item).to.have.property("id"));\n});`,
  },
  {
    label: "Cookie is present",
    code: `pm.test("Cookie session is present", function () {\n  pm.expect(pm.cookies.has("session")).to.be.true;\n});`,
  },
].map((s) => ({ ...s, phase: "post" as const }));

const REQUESTS: Snippet[] = [
  {
    label: "Send a request",
    code: `pm.sendRequest("https://example.com/api", function (err, response) {\n  if (err) return console.error(err);\n  console.log(response.json());\n});`,
  },
  {
    label: "Fetch a token (client credentials)",
    phase: "pre",
    code: `pm.sendRequest({\n  url: pm.environment.get("token_url"),\n  method: "POST",\n  header: { "Content-Type": "application/x-www-form-urlencoded" },\n  body: {\n    mode: "urlencoded",\n    urlencoded: [\n      { key: "grant_type", value: "client_credentials" },\n      { key: "client_id", value: pm.environment.get("client_id") },\n      { key: "client_secret", value: pm.environment.get("client_secret") },\n    ],\n  },\n}, function (err, res) {\n  if (err) return console.error(err);\n  pm.environment.set("access_token", res.json().access_token);\n});`,
  },
  {
    label: "Add a header",
    phase: "pre",
    code: `pm.request.headers.upsert({ key: "X-Request-Id", value: pm.variables.replaceIn("{{$randomUUID}}") });`,
  },
  {
    label: "Sign the body (HMAC-SHA256)",
    phase: "pre",
    code: `const secret = pm.environment.get("api_secret");\nconst signature = CryptoJS.HmacSHA256(pm.request.body.raw || "", secret).toString(CryptoJS.enc.Hex);\npm.request.headers.upsert({ key: "X-Signature", value: signature });`,
  },
  { label: "Skip this request", phase: "pre", code: `pm.execution.skipRequest();` },
  { label: "Runner: go to a request next", code: `pm.execution.setNextRequest("request_name");` },
  { label: "Runner: stop the run", code: `pm.execution.setNextRequest(null);` },
];

const UTILITIES: Snippet[] = [
  { label: "Log the response", phase: "post", code: `console.log(pm.response.json());` },
  { label: "Convert XML body to JSON", phase: "post", code: `const jsonObject = xml2Json(pm.response.text());` },
  { label: "Timestamp variable", code: `pm.environment.set("timestamp", Date.now());` },
  { label: "Base64-encode a value", code: `const encoded = btoa("user:password");` },
  { label: "Format a date (moment)", code: `const moment = require("moment");\npm.environment.set("today", moment().format("YYYY-MM-DD"));` },
  {
    label: "Show the response as a table",
    phase: "post",
    code: "const template = `\n<table>\n  <tr><th>Key</th><th>Value</th></tr>\n  {{#each rows}}<tr><td>{{key}}</td><td>{{value}}</td></tr>{{/each}}\n</table>`;\nconst body = pm.response.json();\npm.visualizer.set(template, {\n  rows: Object.entries(body).map(([key, value]) => ({ key, value: JSON.stringify(value) })),\n});",
  },
];

const GROUPS: { title: string; items: Snippet[] }[] = [
  { title: "Tests", items: TESTS },
  { title: "Variables", items: VARIABLES },
  { title: "Requests & runner", items: REQUESTS },
  { title: "Utilities", items: UTILITIES },
];

/** Insert `code` after the cursor's line (on it, when it's blank), or at the
 *  end when the editor was never clicked — never in the middle of a
 *  statement — keeping a blank line between it and its neighbours. */
export function insertSnippet(view: EditorView | null, code: string, fallback: (code: string) => void) {
  if (!view) {
    fallback(code);
    return;
  }
  const { state } = view;
  const doc = state.doc;
  const head = state.selection.main.head;
  let pos = doc.length;
  if (!(head === 0 && doc.length > 0)) {
    const line = doc.lineAt(head);
    pos = line.text.trim() === "" ? line.from : line.to;
  }
  const before = doc.sliceString(Math.max(0, pos - 2), pos);
  const after = doc.sliceString(pos, pos + 1);
  let text = code;
  if (pos > 0 && !before.endsWith("\n\n")) text = (before.endsWith("\n") ? "\n" : "\n\n") + text;
  if (after && after !== "\n") text += "\n";
  view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, scrollIntoView: true });
  view.focus();
}

/** "Snippets" dropdown: grouped, searchable, filtered to the script phase. */
export function SnippetMenu({ phase, onPick }: { phase: ScriptPhase; onPick: (code: string) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return GROUPS.map((g) => ({
      title: g.title,
      items: g.items.filter((s) => (!s.phase || s.phase === phase) && (!needle || s.label.toLowerCase().includes(needle))),
    })).filter((g) => g.items.length);
  }, [phase, q]);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    setPos({ left: Math.min(r.left, window.innerWidth - 300), top: r.bottom + 4 });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node) || btnRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => {
          setQ("");
          setOpen((o) => !o);
        }}
        aria-expanded={open}
        className="no-drag inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-50 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-300 dark:hover:bg-white/[0.07]"
      >
        Snippets <ChevronDown size={12} />
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            style={{ position: "fixed", left: pos.left, top: pos.top }}
            className="z-50 flex max-h-[60vh] w-72 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-xl dark:border-white/10 dark:bg-[#141922]"
          >
            <label className="flex items-center gap-1.5 border-b border-slate-100 px-2 py-1.5 dark:border-white/[0.06]">
              <Search size={12} className="text-slate-400" />
              <input
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search snippets"
                aria-label="Search snippets"
                className="w-full bg-transparent text-xs text-slate-700 outline-none placeholder:text-slate-400 dark:text-slate-200"
              />
            </label>
            <div className="min-h-0 flex-1 overflow-auto py-1">
              {groups.length === 0 && <div className="px-3 py-3 text-xs text-slate-400">No snippet matches.</div>}
              {groups.map((g) => (
                <div key={g.title}>
                  <div className="px-3 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                    {g.title}
                  </div>
                  {g.items.map((s) => (
                    <button
                      key={s.label}
                      type="button"
                      title={s.code}
                      onClick={() => {
                        onPick(s.code);
                        setOpen(false);
                      }}
                      className={cx(
                        "block w-full truncate px-3 py-1 text-left text-xs text-slate-700 transition hover:bg-indigo-500/10 hover:text-indigo-600",
                        "dark:text-slate-200 dark:hover:text-indigo-300",
                      )}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
