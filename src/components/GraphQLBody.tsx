import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, BookOpen, FileUp, Loader2, RefreshCw, Search, Undo2, X } from "lucide-react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import type { EditorView } from "@codemirror/view";
import { useStore } from "../store";
import { getUiPref, probeRequest, readTextFile, setUiPref } from "../lib/api";
import { resolveRequestAuth } from "../lib/authResolve";
import type { Body } from "../lib/types";
import type { VarIndex } from "../lib/varIndex";
import {
  buildOperation,
  INTROSPECTION_QUERY,
  namedTypeName,
  rootDocs,
  schemaFromIntrospection,
  schemaFromText,
  schemaStats,
  schemaToSdl,
  searchTypes,
  typeDoc,
  type DocField,
  type GraphQLSchema,
  type RootDocs,
} from "../lib/gqlSchema";
import { gqlExtensions, updateSchema } from "../lib/gqlEditor";
import { CodeEditor } from "./CodeEditor";
import { Panel, cx } from "./ui";

// ---------------------------------------------------------------------------
// Schemas by endpoint: kept in memory, and as SDL in the app database so
// completion works straight away next time.

interface SchemaEntry {
  schema: GraphQLSchema;
  source: "introspection" | "file";
  name: string;
  at: number;
}

const memory = new Map<string, SchemaEntry>();
/** Endpoints introspected (or tried) this session — auto-fetch once each. */
const attempted = new Set<string>();
const MAX_SAVED_SDL = 500 * 1024;

function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16);
}
const prefKey = (url: string) => `gql.${fnv(url)}`;

async function loadSaved(url: string): Promise<SchemaEntry | null> {
  try {
    const raw = await getUiPref(prefKey(url));
    if (!raw) return null;
    const v = JSON.parse(raw) as { url: string; sdl: string; source: SchemaEntry["source"]; name: string; at: number };
    if (v.url !== url) return null;
    return { schema: schemaFromText(v.sdl), source: v.source, name: v.name, at: v.at };
  } catch {
    return null;
  }
}

function remember(url: string, e: SchemaEntry) {
  memory.set(url, e);
  const sdl = schemaToSdl(e.schema);
  if (sdl.length <= MAX_SAVED_SDL) {
    void setUiPref(prefKey(url), JSON.stringify({ url, sdl, source: e.source, name: e.name, at: e.at })).catch(() => {});
  }
}

const resolveUrl = (url: string, vars: Record<string, string>) =>
  url.trim().replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (m, k: string) => vars[k] ?? m);

/** Worth introspecting automatically: no unresolved {{vars}} and a real host. */
const fetchable = (url: string) => !url.includes("{{") && /^(https?:\/\/)?(localhost|[\w-]+(\.[\w-]+)+|\d+\.\d+\.\d+\.\d+)(:\d+)?([/?#]|$)/i.test(url);

/** Send the introspection query with the request's URL, headers and auth. */
async function introspect(): Promise<GraphQLSchema> {
  const st = useStore.getState();
  let req = structuredClone(st.request);
  if (req.auth.kind === "inherit") {
    const src = st.collectionSource;
    const col = src ? st.collections.find((c) => c.id === src.collectionId) : undefined;
    req = resolveRequestAuth(req, col, src?.itemId);
  }
  const res = await probeRequest(
    { ...req, method: "POST", body: { ...req.body, mode: "graphql", raw: INTROSPECTION_QUERY, graphqlVariables: "{}" } },
    st.activeVars(),
  );
  let json: unknown;
  try {
    json = JSON.parse(res.body);
  } catch {
    throw new Error(`The server didn't answer with JSON (HTTP ${res.status}). Is this the GraphQL endpoint?`);
  }
  try {
    return schemaFromIntrospection(json);
  } catch (e) {
    if (res.status >= 400) throw new Error(`HTTP ${res.status} ${res.statusText}: ${(e as Error).message}`);
    throw e;
  }
}

type Status = { kind: "idle" } | { kind: "loading" } | { kind: "error"; message: string };

function useEndpointSchema() {
  const url = useStore((s) => s.request.url);
  const activeVars = useStore((s) => s.activeVars);
  // Re-resolve when environments change.
  useStore((s) => s.activeEnvId);
  const key = resolveUrl(url, activeVars());
  const [entry, setEntry] = useState<SchemaEntry | null>(() => memory.get(key) ?? null);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const keyRef = useRef(key);
  keyRef.current = key;

  const refresh = useCallback(async (quiet = false) => {
    const k = keyRef.current;
    attempted.add(k);
    if (!quiet) setStatus({ kind: "loading" });
    try {
      const schema = await introspect();
      const e: SchemaEntry = { schema, source: "introspection", name: "", at: Date.now() };
      remember(k, e);
      if (keyRef.current === k) {
        setEntry(e);
        setStatus({ kind: "idle" });
      }
    } catch (err) {
      if (keyRef.current === k) setStatus({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  const loadFile = useCallback(async () => {
    const picked = await openFileDialog({ multiple: false, title: "Choose a GraphQL schema", filters: [{ name: "GraphQL schema", extensions: ["graphql", "graphqls", "gql", "sdl", "json"] }] });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (!path) return;
    try {
      const schema = schemaFromText(await readTextFile(path));
      const e: SchemaEntry = { schema, source: "file", name: path.split(/[\\/]/).pop() ?? path, at: Date.now() };
      remember(keyRef.current, e);
      attempted.add(keyRef.current);
      setEntry(e);
      setStatus({ kind: "idle" });
    } catch (err) {
      setStatus({ kind: "error", message: `That file isn't a GraphQL schema: ${err instanceof Error ? err.message : String(err)}` });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setStatus({ kind: "idle" });
    const known = memory.get(key);
    setEntry(known ?? null);
    const timer = setTimeout(async () => {
      let e = known ?? null;
      if (!e) {
        e = await loadSaved(key);
        if (cancelled) return;
        if (e) {
          memory.set(key, e);
          setEntry(e);
        }
      }
      // Introspect once per endpoint per session (a loaded file is left alone).
      if (!attempted.has(key) && e?.source !== "file" && fetchable(key)) void refresh(!!e);
    }, 700);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, refresh]);

  return { key, entry, status, refresh, loadFile };
}

// ---------------------------------------------------------------------------

export default function GraphQLBody({ body, setBody, varIndex }: { body: Body; setBody: (p: Partial<Body>) => void; varIndex: VarIndex }) {
  const { key, entry, status, refresh, loadFile } = useEndpointSchema();
  const schema = entry?.schema ?? null;
  const [docsOpen, setDocsOpen] = useState(false);
  const [focus, setFocus] = useState<string[]>([]);
  const [undo, setUndo] = useState<{ raw: string; vars: string } | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [viewReady, setViewReady] = useState(0);

  // ⌘-click in the query opens that type in the docs.
  const showRef = useRef<(field?: string, type?: string, parent?: string) => void>(() => {});
  showRef.current = (_field, type, parent) => {
    const name = namedTypeName(parent || type || "");
    if (!name) return;
    setDocsOpen(true);
    setFocus([name]);
  };
  const extensions = useMemo(() => gqlExtensions(null, (f, t, p) => showRef.current(f, t, p)), []);
  useEffect(() => {
    if (viewRef.current) updateSchema(viewRef.current, schema ?? undefined);
  }, [schema, viewReady]);

  const applyOperation = (kind: RootDocs["kind"], field: string) => {
    if (!schema) return;
    const op = buildOperation(schema, kind, field);
    if (!op) return;
    if (body.raw.trim()) setUndo({ raw: body.raw, vars: body.graphqlVariables });
    setBody({ raw: op.query, graphqlVariables: JSON.stringify(op.variables, null, 2) });
  };
  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => setUndo(null), 12_000);
    return () => clearTimeout(t);
  }, [undo]);

  const stats = schema ? schemaStats(schema) : null;
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  return (
    <div className="flex h-full flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <span
          className={cx(
            "flex min-w-0 max-w-[60%] items-center gap-1.5 rounded-md px-2 py-1",
            status.kind === "error" ? "bg-rose-500/10 text-rose-600 dark:text-rose-400" : stats ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" : "bg-slate-100 text-slate-500 dark:bg-white/[0.05] dark:text-slate-400",
          )}
          title={
            status.kind === "error"
              ? status.message
              : entry
                ? `${entry.source === "file" ? `From ${entry.name}` : `From introspection of ${key}`} · ${new Date(entry.at).toLocaleString()}. Used for autocomplete, checks and docs.`
                : "Pulse asks the endpoint for its schema (introspection) so it can autocomplete and check your query."
          }
          aria-label="Schema status"
        >
          {status.kind === "loading" && <Loader2 size={11} className="shrink-0 animate-spin" />}
          <span className="truncate">
            {status.kind === "loading"
              ? "Fetching schema…"
              : status.kind === "error"
                ? `No schema: ${status.message}`
                : stats
                  ? `Schema: ${plural(stats.types, "type")} · ${plural(stats.queries, "query", "queries")}${stats.mutations ? ` · ${plural(stats.mutations, "mutation")}` : ""}${entry?.source === "file" ? ` (${entry.name})` : ""}`
                  : fetchable(key)
                    ? "No schema yet"
                    : "No schema — enter the endpoint URL, or load a schema file"}
          </span>
        </span>
        <button onClick={() => void refresh()} disabled={status.kind === "loading" || !key} className="flex items-center gap-1 text-indigo-500 hover:underline disabled:opacity-50" title="Ask the endpoint for its schema (introspection), using this request's headers and auth">
          <RefreshCw size={11} /> {entry ? "Refresh schema" : "Fetch schema"}
        </button>
        <button onClick={() => void loadFile()} className="flex items-center gap-1 text-indigo-500 hover:underline" title="Use a schema file (.graphql SDL or introspection .json) when introspection is turned off">
          <FileUp size={11} /> Load schema file…
        </button>
        <button
          onClick={() => setDocsOpen((v) => !v)}
          disabled={!schema}
          className={cx("ml-auto flex items-center gap-1 rounded-md px-2 py-1 disabled:opacity-40", docsOpen ? "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300" : "text-slate-500 hover:bg-slate-100 dark:hover:bg-white/[0.06]")}
          title={schema ? "Browse the schema; ⌘-click a field in the query to jump here" : "Fetch or load a schema first"}
          aria-pressed={docsOpen}
        >
          <BookOpen size={12} /> Schema docs
        </button>
      </div>
      {undo && (
        <div className="flex items-center gap-2 rounded-md bg-indigo-500/10 px-2 py-1 text-[11px] text-indigo-700 dark:text-indigo-300">
          Replaced the query with a generated one.
          <button
            onClick={() => {
              setBody({ raw: undo.raw, graphqlVariables: undo.vars });
              setUndo(null);
            }}
            className="flex items-center gap-1 font-medium hover:underline"
          >
            <Undo2 size={11} /> Undo
          </button>
        </div>
      )}
      <div className="flex min-h-0 flex-1 gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <div className="min-h-0 flex-1">
            <div className="mb-1 flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Query</span>
              {schema && <span className="text-[10px] font-normal text-slate-400">Ctrl-Space completes · ⌘-click opens docs</span>}
            </div>
            <Panel className="h-[calc(100%-1.5rem)] overflow-hidden">
              <CodeEditor
                value={body.raw}
                variables={varIndex}
                searchable
                onChange={(v) => setBody({ raw: v })}
                extraExtensions={extensions}
                onView={(v) => {
                  viewRef.current = v;
                  setViewReady((n) => n + 1);
                }}
                placeholder={"query {\n  viewer { login }\n}"}
              />
            </Panel>
          </div>
          <div className="h-40 shrink-0">
            <div className="mb-1 text-xs font-medium text-slate-500 dark:text-slate-400">Variables (JSON)</div>
            <Panel className="h-[calc(100%-1.5rem)] overflow-hidden">
              <CodeEditor value={body.graphqlVariables} variables={varIndex} searchable onChange={(v) => setBody({ graphqlVariables: v })} lang="json" placeholder={"{}"} />
            </Panel>
          </div>
        </div>
        {docsOpen && schema && <SchemaDocs schema={schema} focus={focus} setFocus={setFocus} onUse={applyOperation} onClose={() => setDocsOpen(false)} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Docs panel

function TypeLink({ type, onOpen }: { type: string; onOpen: (name: string) => void }) {
  const name = namedTypeName(type);
  const [pre, post] = type.split(name);
  return (
    <span className="font-mono">
      {pre}
      <button onClick={() => onOpen(name)} className="text-amber-600 hover:underline dark:text-amber-400">
        {name}
      </button>
      {post}
    </span>
  );
}

function FieldRow({ f, onOpen, onUse }: { f: DocField; onOpen: (n: string) => void; onUse?: () => void }) {
  return (
    <div className={cx("group border-b border-slate-100 py-1.5 last:border-0 dark:border-white/[0.05]", f.deprecated && "opacity-60")}>
      <div className="flex items-start gap-1">
        <div className="min-w-0 flex-1 break-words font-mono text-[11px]">
          <span className={cx("font-semibold text-indigo-600 dark:text-indigo-300", f.deprecated && "line-through")}>{f.name}</span>
          {f.args.length > 0 && (
            <span className="text-slate-500">
              (
              {f.args.map((a, i) => (
                <span key={a.name}>
                  {i > 0 && ", "}
                  <span className={a.required ? "text-slate-700 dark:text-slate-200" : ""}>{a.name}</span>: <TypeLink type={a.type} onOpen={onOpen} />
                  {a.defaultValue !== null && <span className="text-slate-400"> = {a.defaultValue}</span>}
                </span>
              ))}
              )
            </span>
          )}
          <span className="text-slate-400">: </span>
          <TypeLink type={f.type} onOpen={onOpen} />
        </div>
        {onUse && (
          <button onClick={onUse} className="shrink-0 rounded px-1.5 text-[10px] font-medium text-indigo-500 opacity-0 hover:bg-indigo-500/10 focus:opacity-100 group-hover:opacity-100" title="Write a ready-to-run operation for this field into the editor">
            Use
          </button>
        )}
      </div>
      {(f.description || f.deprecated) && (
        <div className="mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
          {f.deprecated ? `Deprecated: ${f.deprecated}. ` : ""}
          {f.description}
        </div>
      )}
    </div>
  );
}

function SchemaDocs({
  schema,
  focus,
  setFocus,
  onUse,
  onClose,
}: {
  schema: GraphQLSchema;
  focus: string[];
  setFocus: (f: string[]) => void;
  onUse: (kind: RootDocs["kind"], field: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const open = (name: string) => {
    setQ("");
    setFocus([...focus, name]);
  };
  const current = focus.length ? typeDoc(schema, focus[focus.length - 1]) : null;
  const roots = useMemo(() => rootDocs(schema), [schema]);
  const matches = useMemo(() => (q.trim() ? searchTypes(schema, q).slice(0, 60) : []), [schema, q]);
  const rootMatches = useMemo(
    () => (q.trim() ? roots.flatMap((r) => r.fields.filter((f) => f.name.toLowerCase().includes(q.trim().toLowerCase())).map((f) => ({ r, f }))).slice(0, 40) : []),
    [roots, q],
  );
  const KIND_LABEL = { query: "Queries", mutation: "Mutations", subscription: "Subscriptions" } as const;

  return (
    <Panel className="flex w-80 shrink-0 flex-col overflow-hidden p-0">
      <div role="region" aria-label="Schema docs" className="flex items-center gap-1.5 border-b border-slate-200 px-2 py-1.5 dark:border-white/[0.08]">
        {focus.length > 0 ? (
          <button onClick={() => setFocus(focus.slice(0, -1))} className="rounded p-0.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-white/[0.06]" aria-label="Back">
            <ArrowLeft size={13} />
          </button>
        ) : (
          <Search size={12} className="ml-0.5 text-slate-400" />
        )}
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search types and fields" aria-label="Search schema" className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-slate-400" />
        <button onClick={onClose} className="rounded p-0.5 text-slate-400 hover:bg-slate-100 dark:hover:bg-white/[0.06]" aria-label="Close schema docs">
          <X size={13} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-3 py-2 text-xs">
        {q.trim() ? (
          <>
            {rootMatches.map(({ r, f }) => (
              <FieldRow key={`${r.kind}.${f.name}`} f={f} onOpen={open} onUse={r.kind === "subscription" ? undefined : () => onUse(r.kind, f.name)} />
            ))}
            {matches.length > 0 && <div className="mb-1 mt-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">Types</div>}
            {matches.map((n) => (
              <button key={n} onClick={() => open(n)} className="block w-full truncate py-0.5 text-left font-mono text-[11px] text-amber-600 hover:underline dark:text-amber-400">
                {n}
              </button>
            ))}
            {!matches.length && !rootMatches.length && <div className="py-4 text-center text-slate-400">Nothing matches “{q}”.</div>}
          </>
        ) : current ? (
          <div>
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-sm font-semibold text-slate-800 dark:text-slate-100">{current.name}</span>
              <span className="text-[10px] uppercase tracking-wider text-slate-400">{current.kind}</span>
            </div>
            {current.description && <p className="mt-1 whitespace-pre-wrap text-[11px] leading-snug text-slate-500 dark:text-slate-400">{current.description}</p>}
            {current.interfaces.length > 0 && (
              <div className="mt-1 text-[11px] text-slate-500">
                Implements{" "}
                {current.interfaces.map((i, k) => (
                  <span key={i}>
                    {k > 0 && ", "}
                    <TypeLink type={i} onOpen={open} />
                  </span>
                ))}
              </div>
            )}
            {current.fields.length > 0 && (
              <>
                <div className="mb-0.5 mt-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">{current.kind === "input" ? "Input fields" : "Fields"}</div>
                {current.fields.map((f) => (
                  <FieldRow key={f.name} f={f} onOpen={open} />
                ))}
              </>
            )}
            {current.possibleTypes.length > 0 && (
              <>
                <div className="mb-0.5 mt-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">{current.kind === "union" ? "One of" : "Implemented by"}</div>
                {current.possibleTypes.map((t) => (
                  <div key={t}>
                    <TypeLink type={t} onOpen={open} />
                  </div>
                ))}
              </>
            )}
            {current.enumValues.length > 0 && (
              <>
                <div className="mb-0.5 mt-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">Values</div>
                {current.enumValues.map((v) => (
                  <div key={v.name} className={cx("py-0.5", v.deprecated && "opacity-60")}>
                    <span className="font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-200">{v.name}</span>
                    {(v.description || v.deprecated) && <span className="ml-1.5 text-[11px] text-slate-500">{v.deprecated ? `Deprecated: ${v.deprecated}. ` : ""}{v.description}</span>}
                  </div>
                ))}
              </>
            )}
          </div>
        ) : (
          roots.map((r) => (
            <section key={r.kind} className="mb-3">
              <div className="mb-0.5 flex items-baseline justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{KIND_LABEL[r.kind]}</span>
                <button onClick={() => open(r.typeName)} className="font-mono text-[10px] text-amber-600 hover:underline dark:text-amber-400">
                  {r.typeName}
                </button>
              </div>
              {r.fields.map((f) => (
                <FieldRow key={f.name} f={f} onOpen={open} onUse={r.kind === "subscription" ? undefined : () => onUse(r.kind, f.name)} />
              ))}
            </section>
          ))
        )}
      </div>
    </Panel>
  );
}
