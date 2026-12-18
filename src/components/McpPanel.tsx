import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, Boxes, FileText, Info, MessageSquare, Play, RefreshCw, Terminal, Trash2, Wrench } from "lucide-react";
import { useStore, type McpLogEntry } from "../store";
import { getUiPref, setUiPref } from "../lib/api";
import { argsTemplate, contentViews, paramsOf, parseTrusted, TRUST_KEY, type ContentView, type McpPrompt, type McpResource, type McpTool } from "../lib/mcp";
import { formatMs } from "../lib/format";
import { CodeEditor } from "./CodeEditor";
import { BodyPortal, Button, EmptyState, Panel, cx, useEscapeKey } from "./ui";

/** Connect, first asking before Pulse runs a local command it hasn't run before. */
export function useMcpConnect() {
  const connect = useStore((s) => s.mcpConnect);
  const [confirm, setConfirm] = useState<string | null>(null);
  useEscapeKey(() => setConfirm(null), confirm !== null);
  const run = async () => {
    const st = useStore.getState();
    if (st.request.mcp?.transport === "stdio") {
      const cmd = st.request.url.trim();
      const trusted = parseTrusted(await getUiPref(TRUST_KEY).catch(() => null));
      if (cmd && !trusted.includes(cmd)) {
        setConfirm(cmd);
        return;
      }
    }
    void connect();
  };
  const dialog = confirm ? (
    <BodyPortal>
      <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 backdrop-blur-sm" onClick={() => setConfirm(null)}>
        <Panel className="w-[34rem] max-w-[94vw] p-0 shadow-2xl">
          <div onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Run a local program" className="space-y-3 p-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-slate-100">
              <Terminal size={16} className="text-amber-500" /> Run this program on your Mac?
            </div>
            <pre className="whitespace-pre-wrap break-all rounded-lg bg-slate-100 px-3 py-2 font-mono text-xs text-slate-700 dark:bg-white/[0.05] dark:text-slate-200">{confirm}</pre>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              A stdio MCP server is a program Pulse starts with your permissions. Only run commands you trust — especially ones that came
              from an imported collection. Pulse remembers your answer for this exact command.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                autoFocus
                onClick={async () => {
                  const cmd = confirm;
                  setConfirm(null);
                  const trusted = parseTrusted(await getUiPref(TRUST_KEY).catch(() => null));
                  await setUiPref(TRUST_KEY, JSON.stringify([...trusted.filter((c) => c !== cmd), cmd].slice(-50))).catch(() => {});
                  void connect();
                }}
              >
                Run and connect
              </Button>
            </div>
          </div>
        </Panel>
      </div>
    </BodyPortal>
  ) : null;
  return { connect: run, dialog };
}

type Tab = "tools" | "resources" | "prompts" | "log";

export function McpPanel() {
  const raw = useStore((s) => s.mcp);
  const activeTabId = useStore((s) => s.activeTabId);
  const clear = useStore((s) => s.mcpClearLog);
  const refresh = useStore((s) => s.mcpRefresh);
  const transport = useStore((s) => (s.request.mcp?.transport === "stdio" ? "stdio" : "http"));
  const mcp = raw.ownerTabId === activeTabId ? raw : { ...raw, status: "idle" as const, server: null, tools: [], resources: [], prompts: [], log: [], error: null };
  const [tab, setTab] = useState<Tab>("tools");
  const info = (mcp.server?.serverInfo ?? {}) as { name?: string; version?: string; title?: string };
  const instructions = typeof mcp.server?.instructions === "string" ? mcp.server.instructions : "";
  const open = mcp.status === "open";
  useEffect(() => {
    if (open && !mcp.tools.length && (mcp.resources.length || mcp.prompts.length)) setTab(mcp.resources.length ? "resources" : "prompts");
  }, [open, mcp.tools.length, mcp.resources.length, mcp.prompts.length]);

  const dot = { idle: "bg-slate-400", connecting: "bg-amber-500 animate-pulse", open: "bg-emerald-500", closed: "bg-slate-400", error: "bg-rose-500" }[mcp.status];
  const label = { idle: "Idle", connecting: "Connecting", open: "Connected", closed: "Closed", error: "Error" }[mcp.status];
  const tabs: { value: Tab; label: string; count?: number; icon: typeof Wrench }[] = [
    { value: "tools", label: "Tools", count: mcp.tools.length, icon: Wrench },
    { value: "resources", label: "Resources", count: mcp.resources.length, icon: FileText },
    { value: "prompts", label: "Prompts", count: mcp.prompts.length, icon: MessageSquare },
    { value: "log", label: "Log", count: mcp.log.length, icon: Terminal },
  ];

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-slate-200 px-4 py-2.5 dark:border-white/[0.08]">
        <div className="flex items-center gap-3">
          <span className={cx("flex items-center gap-1.5 text-sm font-semibold", mcp.status === "error" ? "text-rose-500" : open ? "text-emerald-500" : "text-slate-400")}>
            <span className={cx("h-2 w-2 rounded-full", dot)} />
            {label}
          </span>
          <span className="text-xs font-medium text-slate-500 dark:text-slate-400">MCP · {transport === "stdio" ? "stdio" : "HTTP"}</span>
          {info.name && (
            <span className="truncate font-mono text-xs text-slate-500" title={`protocol ${String(mcp.server?.protocolVersion ?? "")}`}>
              {info.title ?? info.name} {info.version}
            </span>
          )}
          <div className="ml-auto flex items-center gap-1">
            {open && (
              <button onClick={() => void refresh()} title="List tools, resources and prompts again" className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100 dark:hover:bg-white/[0.06]">
                <RefreshCw size={12} /> Refresh
              </button>
            )}
            <button onClick={clear} title="Clear the log" className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100 dark:hover:bg-white/[0.06]">
              <Trash2 size={12} /> Clear
            </button>
          </div>
        </div>
        {mcp.error && <div className="mt-1.5 rounded-md bg-rose-500/10 px-2 py-1 text-[11px] text-rose-600 dark:text-rose-400">{mcp.error}</div>}
        {instructions && open && (
          <details className="mt-1.5 text-[11px] text-slate-500">
            <summary className="cursor-pointer">Server instructions</summary>
            <p className="mt-1 whitespace-pre-wrap">{instructions}</p>
          </details>
        )}
      </div>
      {mcp.status === "idle" && !mcp.log.length ? (
        <EmptyState
          icon={<Boxes size={40} strokeWidth={1.3} />}
          title="MCP client"
          subtitle={
            transport === "stdio"
              ? "Enter the command that starts a local MCP server — e.g. npx -y @modelcontextprotocol/server-everything — and hit Connect. Set environment variables in the Env tab."
              : "Enter a Streamable HTTP endpoint — e.g. https://mcp.example.com/mcp — and hit Connect. Headers and Auth from the builder are sent with every call."
          }
        />
      ) : (
        <>
          <div className="flex gap-1 border-b border-slate-200 px-3 py-1.5 dark:border-white/[0.08]">
            {tabs.map((t) => (
              <button key={t.value} onClick={() => setTab(t.value)} aria-pressed={tab === t.value} className={cx("flex items-center gap-1.5 rounded-md px-2 py-1 text-xs", tab === t.value ? "bg-indigo-500/10 font-medium text-indigo-600 dark:text-indigo-300" : "text-slate-500 hover:bg-slate-100 dark:hover:bg-white/[0.05]")}>
                <t.icon size={12} /> {t.label}
                {!!t.count && <span className="rounded bg-slate-200 px-1 text-[10px] text-slate-600 dark:bg-white/10 dark:text-slate-300">{t.count}</span>}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1">
            {tab === "tools" && <ToolsView tools={mcp.tools} open={open} />}
            {tab === "resources" && <ResourcesView resources={mcp.resources} open={open} />}
            {tab === "prompts" && <PromptsView prompts={mcp.prompts} open={open} />}
            {tab === "log" && <LogView log={mcp.log} />}
          </div>
        </>
      )}
    </div>
  );
}

function ListPane<T>({ items, selected, onSelect, name, sub, empty }: { items: T[]; selected: number; onSelect: (i: number) => void; name: (t: T) => string; sub: (t: T) => string; empty: string }) {
  const [q, setQ] = useState("");
  const shown = items.map((t, i) => ({ t, i })).filter(({ t }) => !q.trim() || `${name(t)} ${sub(t)}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div className="flex w-56 shrink-0 flex-col border-r border-slate-200 dark:border-white/[0.08]">
      {items.length > 8 && <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter" aria-label="Filter list" className="m-2 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03]" />}
      <div className="min-h-0 flex-1 overflow-auto py-1">
        {!items.length && <div className="px-3 py-4 text-[11px] text-slate-400">{empty}</div>}
        {shown.map(({ t, i }) => (
          <button key={i} onClick={() => onSelect(i)} className={cx("block w-full px-3 py-1.5 text-left", i === selected ? "bg-indigo-500/10" : "hover:bg-slate-50 dark:hover:bg-white/[0.03]")}>
            <div className="truncate font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-200">{name(t)}</div>
            {sub(t) && <div className="truncate text-[10px] text-slate-400">{sub(t)}</div>}
          </button>
        ))}
      </div>
    </div>
  );
}

function ResultView({ result, ms, error }: { result: unknown; ms: number | null; error: string | null }) {
  if (error) return <div className="rounded-md bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">{error}</div>;
  if (result === undefined) return null;
  const r = (result ?? {}) as Record<string, unknown>;
  const views = contentViews(r.content ?? r.contents ?? (r.messages as { content: unknown }[] | undefined)?.map((m) => m.content));
  const structured = r.structuredContent;
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-[11px]">
        {r.isError ? (
          <span className="flex items-center gap-1 font-semibold text-rose-500">
            <AlertTriangle size={12} /> The tool reported an error
          </span>
        ) : (
          <span className="font-semibold text-emerald-600 dark:text-emerald-400">Result</span>
        )}
        {ms !== null && <span className="text-slate-400">{formatMs(ms)}</span>}
      </div>
      {views.map((v, i) => (
        <ContentBlock key={i} v={v} />
      ))}
      {structured !== undefined && (
        <div>
          <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">Structured content</div>
          <pre className="max-h-80 overflow-auto rounded-md bg-slate-50 p-2 font-mono text-[11px] dark:bg-white/[0.03]">{JSON.stringify(structured, null, 2)}</pre>
        </div>
      )}
      {!views.length && structured === undefined && <pre className="max-h-96 overflow-auto rounded-md bg-slate-50 p-2 font-mono text-[11px] dark:bg-white/[0.03]">{JSON.stringify(result, null, 2)}</pre>}
    </div>
  );
}

function ContentBlock({ v }: { v: ContentView }) {
  const [pretty, setPretty] = useState(true);
  const box = "max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-slate-50 p-2 font-mono text-[11px] text-slate-700 dark:bg-white/[0.03] dark:text-slate-200";
  if (v.kind === "text")
    return (
      <div>
        {v.json !== undefined && (
          <button onClick={() => setPretty((p) => !p)} className="mb-0.5 text-[10px] text-indigo-500 hover:underline">
            {pretty ? "Raw" : "Pretty"}
          </button>
        )}
        <pre className={box}>{v.json !== undefined && pretty ? JSON.stringify(v.json, null, 2) : v.text}</pre>
      </div>
    );
  if (v.kind === "image") return <img src={v.src} alt="Image returned by the server" className="max-h-80 rounded-md border border-slate-200 dark:border-white/10" />;
  if (v.kind === "audio") return <audio controls src={v.src} className="w-full" />;
  if (v.kind === "resource")
    return (
      <div>
        <div className="mb-0.5 font-mono text-[10px] text-slate-400">
          {v.uri}
          {v.mimeType ? ` · ${v.mimeType}` : ""}
        </div>
        {v.text !== undefined && <pre className={box}>{v.text}</pre>}
      </div>
    );
  return <pre className={box}>{JSON.stringify(v.json, null, 2)}</pre>;
}

function useCall() {
  const call = useStore((s) => s.mcpCall);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<unknown>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [ms, setMs] = useState<number | null>(null);
  const run = async (method: string, params: unknown) => {
    setBusy(true);
    setError(null);
    setResult(undefined);
    const t0 = performance.now();
    try {
      setResult(await call(method, params));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMs(performance.now() - t0);
      setBusy(false);
    }
  };
  const reset = () => {
    setResult(undefined);
    setError(null);
    setMs(null);
  };
  return { busy, result, error, ms, run, reset };
}

/** Per-tool argument drafts survive switching between tools. */
const drafts = new Map<string, string>();

function ToolsView({ tools, open }: { tools: McpTool[]; open: boolean }) {
  const [sel, setSel] = useState(0);
  const tool = tools[Math.min(sel, tools.length - 1)];
  const [args, setArgs] = useState("");
  const [argErr, setArgErr] = useState<string | null>(null);
  const c = useCall();
  useEffect(() => {
    if (!tool) return;
    setArgs(drafts.get(tool.name) ?? argsTemplate(tool));
    setArgErr(null);
    c.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool?.name]);
  const params = useMemo(() => paramsOf(tool?.inputSchema), [tool]);
  const runTool = () => {
    let parsed: unknown = {};
    try {
      parsed = args.trim() ? JSON.parse(args) : {};
    } catch (e) {
      setArgErr(`Arguments aren't valid JSON: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      setArgErr("Arguments must be a JSON object.");
      return;
    }
    const missing = params.filter((p) => p.required && !(p.name in (parsed as object))).map((p) => p.name);
    if (missing.length) {
      setArgErr(`Missing required argument${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
      return;
    }
    setArgErr(null);
    void c.run("tools/call", { name: tool.name, arguments: parsed });
  };
  return (
    <div className="flex h-full">
      <ListPane items={tools} selected={sel} onSelect={setSel} name={(t) => t.name} sub={(t) => t.title ?? t.description ?? ""} empty={open ? "This server has no tools." : "Connect to list tools."} />
      {tool && (
        <div className="min-w-0 flex-1 space-y-2 overflow-auto p-3">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="font-mono text-sm font-semibold text-slate-800 dark:text-slate-100">{tool.name}</div>
              {tool.description && <p className="mt-0.5 whitespace-pre-wrap text-xs text-slate-500 dark:text-slate-400">{tool.description}</p>}
            </div>
            {tool.annotations?.destructiveHint && <span className="shrink-0 rounded bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-rose-500">may change data</span>}
            {tool.annotations?.readOnlyHint && <span className="shrink-0 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-600">read-only</span>}
          </div>
          {params.length > 0 && (
            <table className="w-full text-left text-[11px]">
              <tbody>
                {params.map((p) => (
                  <tr key={p.name} className="border-t border-slate-100 dark:border-white/[0.05]">
                    <td className="py-1 pr-2 align-top font-mono font-semibold text-slate-700 dark:text-slate-200">
                      {p.name}
                      {p.required && <span className="text-rose-500">*</span>}
                    </td>
                    <td className="py-1 pr-2 align-top font-mono text-amber-600 dark:text-amber-400">{p.type}</td>
                    <td className="py-1 align-top text-slate-500">{p.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div>
            <div className="mb-1 flex items-center justify-between text-[11px] text-slate-500">
              <span>Arguments (JSON)</span>
              <button
                onClick={() => {
                  const t = argsTemplate(tool);
                  setArgs(t);
                  drafts.delete(tool.name);
                }}
                className="text-indigo-500 hover:underline"
              >
                Reset
              </button>
            </div>
            <Panel className="h-40 overflow-hidden">
              <CodeEditor
                value={args}
                lang="json"
                onChange={(v) => {
                  setArgs(v);
                  drafts.set(tool.name, v);
                }}
              />
            </Panel>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="primary" onClick={runTool} disabled={!open || c.busy} className="px-3 py-1 text-xs">
              <Play size={12} /> {c.busy ? "Running…" : "Run tool"}
            </Button>
            {!open && <span className="text-[11px] text-slate-400">Connect to run tools.</span>}
            {argErr && <span className="text-[11px] text-rose-500">{argErr}</span>}
          </div>
          <ResultView result={c.result} ms={c.ms} error={c.error} />
        </div>
      )}
    </div>
  );
}

function ResourcesView({ resources, open }: { resources: McpResource[]; open: boolean }) {
  const [sel, setSel] = useState(0);
  const r = resources[Math.min(sel, resources.length - 1)];
  const c = useCall();
  useEffect(() => c.reset(), [r?.uri]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="flex h-full">
      <ListPane items={resources} selected={sel} onSelect={setSel} name={(x) => x.title ?? x.name ?? x.uri} sub={(x) => x.uri} empty={open ? "This server has no resources." : "Connect to list resources."} />
      {r && (
        <div className="min-w-0 flex-1 space-y-2 overflow-auto p-3">
          <div className="font-mono text-sm font-semibold text-slate-800 dark:text-slate-100">{r.title ?? r.name ?? r.uri}</div>
          <div className="font-mono text-[11px] text-slate-500">
            {r.uri}
            {r.mimeType ? ` · ${r.mimeType}` : ""}
          </div>
          {r.description && <p className="text-xs text-slate-500">{r.description}</p>}
          <Button variant="primary" onClick={() => void c.run("resources/read", { uri: r.uri })} disabled={!open || c.busy} className="px-3 py-1 text-xs">
            <FileText size={12} /> {c.busy ? "Reading…" : "Read"}
          </Button>
          <ResultView result={c.result} ms={c.ms} error={c.error} />
        </div>
      )}
    </div>
  );
}

function PromptsView({ prompts, open }: { prompts: McpPrompt[]; open: boolean }) {
  const [sel, setSel] = useState(0);
  const p = prompts[Math.min(sel, prompts.length - 1)];
  const [args, setArgs] = useState<Record<string, string>>({});
  const c = useCall();
  useEffect(() => {
    setArgs({});
    c.reset();
  }, [p?.name]); // eslint-disable-line react-hooks/exhaustive-deps
  const missing = (p?.arguments ?? []).filter((a) => a.required && !args[a.name]?.trim()).map((a) => a.name);
  return (
    <div className="flex h-full">
      <ListPane items={prompts} selected={sel} onSelect={setSel} name={(x) => x.name} sub={(x) => x.title ?? x.description ?? ""} empty={open ? "This server has no prompts." : "Connect to list prompts."} />
      {p && (
        <div className="min-w-0 flex-1 space-y-2 overflow-auto p-3">
          <div className="font-mono text-sm font-semibold text-slate-800 dark:text-slate-100">{p.name}</div>
          {p.description && <p className="text-xs text-slate-500">{p.description}</p>}
          {(p.arguments ?? []).map((a) => (
            <label key={a.name} className="block space-y-0.5">
              <span className="font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                {a.name}
                {a.required && <span className="text-rose-500">*</span>}
                {a.description && <span className="ml-1.5 font-sans font-normal text-slate-400">{a.description}</span>}
              </span>
              <input value={args[a.name] ?? ""} onChange={(e) => setArgs({ ...args, [a.name]: e.target.value })} aria-label={`Prompt argument ${a.name}`} className="w-full rounded-md border border-slate-200 bg-white px-2 py-1 text-xs outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03]" />
            </label>
          ))}
          <div className="flex items-center gap-2">
            <Button variant="primary" onClick={() => void c.run("prompts/get", { name: p.name, arguments: args })} disabled={!open || c.busy || missing.length > 0} className="px-3 py-1 text-xs">
              <MessageSquare size={12} /> {c.busy ? "Getting…" : "Get prompt"}
            </Button>
            {missing.length > 0 && <span className="text-[11px] text-slate-400">Fill in {missing.join(", ")}.</span>}
          </div>
          {c.result !== undefined && Array.isArray((c.result as { messages?: unknown[] }).messages) ? (
            <div className="space-y-2">
              {((c.result as { messages: { role: string; content: unknown }[] }).messages ?? []).map((m, i) => (
                <div key={i}>
                  <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">{m.role}</div>
                  {contentViews(Array.isArray(m.content) ? m.content : [m.content]).map((v, k) => (
                    <ContentBlock key={k} v={v} />
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <ResultView result={c.result} ms={c.ms} error={c.error} />
          )}
        </div>
      )}
    </div>
  );
}

const LOG_META: Record<McpLogEntry["direction"], { icon: typeof Info; cls: string }> = {
  sent: { icon: ArrowUp, cls: "text-indigo-500" },
  received: { icon: ArrowDown, cls: "text-emerald-500" },
  stderr: { icon: Terminal, cls: "text-amber-500" },
  info: { icon: Info, cls: "text-slate-400" },
  error: { icon: AlertTriangle, cls: "text-rose-500" },
};

function LogView({ log }: { log: McpLogEntry[] }) {
  const end = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState("");
  useEffect(() => end.current?.scrollIntoView({ block: "end" }), [log.length]);
  const shown = q.trim() ? log.filter((l) => l.text.toLowerCase().includes(q.trim().toLowerCase())) : log;
  return (
    <div className="flex h-full flex-col">
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter the log" aria-label="Filter the log" className="mx-3 my-1.5 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03]" />
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
        {shown.map((l) => {
          const m = LOG_META[l.direction];
          let text = l.text;
          if (l.direction === "sent" || l.direction === "received") {
            try {
              text = JSON.stringify(JSON.parse(l.text), null, 2);
            } catch {
              /* keep raw */
            }
          }
          return (
            <div key={l.id} className="flex gap-2 rounded px-2 py-1 hover:bg-slate-50 dark:hover:bg-white/[0.02]">
              <m.icon size={12} className={cx("mt-0.5 shrink-0", m.cls)} />
              <pre className={cx("min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed", l.direction === "info" ? "text-slate-400" : "text-slate-700 dark:text-slate-200")}>{text}</pre>
              <span className="shrink-0 font-mono text-[10px] text-slate-300 dark:text-slate-600">{new Date(l.at).toLocaleTimeString(undefined, { hour12: false })}</span>
            </div>
          );
        })}
        <div ref={end} />
      </div>
    </div>
  );
}
