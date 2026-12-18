import { useMemo, useRef, useState } from "react";
import { ChevronDown, FileCode2, Lock, LockOpen, Plus, RefreshCw, Search, Send, Square, Trash2, Wand2, X } from "lucide-react";
import { useStore } from "../store";
import { CALL_LABEL, callKind, describeMessage, findMethod, formatMessageJson, parseMessageJson, sampleMessage, toBase64, type Method, type Schema } from "../lib/protobuf";
import { ensureSchema, fillVars, schemaSource, useGrpcSchema } from "../lib/grpcSchemaStore";
import { timeAgo } from "../lib/format";
import type { HttpRequest, ProtoFile } from "../lib/types";
import { CodeEditor } from "./CodeEditor";
import { useVarIndex } from "./useVarIndex";
import { grpcMessageCompletion } from "../lib/grpcComplete";
import { AnchoredPanel, Button, Spinner, cx } from "./ui";

/** The request's address with {{variables}} filled in (a string, so it's a stable selection). */
const useResolvedUrl = () => useStore((s) => fillVars(s.request.url, s.activeVars()));

const KIND_SHORT = { unary: "unary", server: "server stream", client: "client stream", bidi: "bidi stream" } as const;

/** Whether the address means TLS (mirrors the backend's rule). */
export function grpcUsesTls(url: string): boolean {
  const s = url.trim();
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(s);
  if (m) return ["grpcs", "https"].includes(m[1].toLowerCase());
  const authority = s.split("/")[0];
  const port = /:(\d+)$/.exec(authority)?.[1];
  return !port || port === "443";
}

function withTls(url: string, tls: boolean): string {
  const rest = url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  return `${tls ? "grpcs" : "grpc"}://${rest}`;
}

/** The lock at the start of the address: TLS on or off. */
export function GrpcTlsToggle() {
  const url = useStore((s) => s.request.url);
  const patch = useStore((s) => s.patch);
  const tls = grpcUsesTls(url);
  return (
    <button
      onClick={() => patch({ url: withTls(url || "localhost:50051", !tls) })}
      title={tls ? "TLS is on (grpcs://). Click for a plaintext connection." : "Plaintext (grpc://). Click to use TLS."}
      aria-label={tls ? "TLS on" : "TLS off"}
      aria-pressed={tls}
      className={cx(
        "no-drag flex items-center border-r border-slate-200 px-2.5 dark:border-white/10",
        tls ? "text-emerald-600 dark:text-emerald-400" : "text-slate-400 hover:text-slate-600",
      )}
    >
      {tls ? <Lock size={14} /> : <LockOpen size={14} />}
    </button>
  );
}

function shortPath(path: string): string {
  const [svc, method] = path.split("/");
  return method ? `${svc.split(".").pop()}/${method}` : path;
}

function KindTag({ m }: { m: Pick<Method, "clientStreaming" | "serverStreaming"> }) {
  const k = callKind(m);
  return (
    <span
      className={cx(
        "shrink-0 rounded px-1 py-px text-[9px] font-semibold uppercase tracking-wide",
        k === "unary" ? "bg-slate-100 text-slate-500 dark:bg-white/[0.06] dark:text-slate-400" : "bg-cyan-500/10 text-cyan-600 dark:text-cyan-400",
      )}
    >
      {KIND_SHORT[k]}
    </span>
  );
}

/** Pick package.Service/Method from the server's reflection or the .proto files. */
export function GrpcMethodPicker() {
  const request = useStore((s) => s.request);
  const patch = useStore((s) => s.patch);
  const busy = useStore((s) => s.grpc.callId !== null && s.grpc.ownerTabId === s.activeTabId);
  const resolvedUrl = useResolvedUrl();
  const entry = useGrpcSchema(request, resolvedUrl);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const btn = useRef<HTMLButtonElement>(null);
  const path = request.grpc?.method ?? "";
  const source = schemaSource(request);

  const load = (force = false) => {
    void ensureSchema(useStore.getState().request, useStore.getState().activeVars(), force).catch(() => {});
  };
  const toggle = () => {
    if (!open && source === "reflection" && (entry.status === "idle" || (entry.cached && entry.status === "ready")) && request.url.trim()) load();
    setOpen((o) => !o);
    setQ("");
  };
  const choose = (m: Method, schema: Schema) => {
    const msg = request.grpc?.message ?? "";
    // Fill in an example unless the user has written their own message.
    const prev = path ? findMethod(schema, path) : undefined;
    const prevSample = prev ? JSON.stringify(sampleMessage(schema, prev.input), null, 2) : null;
    const untouched = !msg.trim() || msg.trim() === "{}" || (prevSample !== null && stripTime(msg) === stripTime(prevSample));
    const message = untouched ? JSON.stringify(sampleMessage(schema, m.input), null, 2) : msg;
    patch({ grpc: { ...request.grpc, method: m.path, message } });
    setOpen(false);
  };

  const groups = useMemo(() => {
    if (!entry.schema) return [];
    const needle = q.trim().toLowerCase();
    return entry.schema.services
      .map((s) => ({ s, methods: s.methods.filter((m) => !needle || m.path.toLowerCase().includes(needle)) }))
      .filter((g) => g.methods.length);
  }, [entry.schema, q]);

  return (
    <>
      <button
        ref={btn}
        onClick={toggle}
        disabled={busy}
        aria-label="gRPC method"
        aria-haspopup="listbox"
        title={path || "Pick the method to call"}
        className={cx(
          "no-drag flex min-w-0 max-w-[42%] shrink items-center gap-1.5 border-l border-slate-200 px-3 text-xs dark:border-white/10",
          path ? "font-mono font-semibold text-slate-700 dark:text-slate-200" : "text-slate-400",
          busy && "opacity-60",
        )}
      >
        {entry.status === "loading" && <Spinner className="h-3 w-3 text-indigo-400" />}
        <span className="truncate">{path ? shortPath(path) : "Select a method"}</span>
        <ChevronDown size={13} className="shrink-0 text-slate-400" />
      </button>
      {open && (
        <AnchoredPanel anchor={btn.current} onClose={() => setOpen(false)}>
          <div role="listbox" aria-label="Methods" className="flex max-h-[60vh] w-[26rem] max-w-[92vw] flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-xl dark:border-white/10 dark:bg-[#1b1d24]">
            <div className="flex items-center gap-2 border-b border-slate-200 px-2.5 py-2 dark:border-white/[0.08]">
              <Search size={13} className="text-slate-400" />
              <input
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && entry.schema) {
                    const first = groups[0]?.methods[0];
                    if (first) choose(first, entry.schema);
                  }
                }}
                placeholder="Search methods"
                aria-label="Search methods"
                className="min-w-0 flex-1 bg-transparent text-xs text-slate-700 outline-none dark:text-slate-200"
              />
              {source === "reflection" && (
                <button onClick={() => load(true)} disabled={entry.status === "loading" || !request.url.trim()} title="Ask the server again" className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100 disabled:opacity-50 dark:hover:bg-white/[0.06]">
                  <RefreshCw size={11} className={entry.status === "loading" ? "animate-spin" : undefined} /> Refresh
                </button>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-auto py-1">
              {entry.status === "loading" && !entry.schema && (
                <div className="flex items-center gap-2 px-3 py-4 text-xs text-slate-500">
                  <Spinner className="h-3.5 w-3.5" /> Asking the server for its services (reflection)…
                </div>
              )}
              {source === "reflection" && !request.url.trim() && <div className="px-3 py-4 text-xs text-slate-500">Enter the server address first — Pulse asks the server which methods it has.</div>}
              {entry.status === "error" && (
                <div className="space-y-2 px-3 py-3 text-xs">
                  <div className="text-rose-600 dark:text-rose-400">{entry.error}</div>
                  <div className="text-slate-500">
                    {source === "reflection" ? "No reflection? Add the service's .proto files in the Definition tab." : "Fix the files in the Definition tab."}
                  </div>
                </div>
              )}
              {entry.schema &&
                groups.map(({ s, methods }) => (
                  <div key={s.fullName} className="py-1">
                    <div className="px-3 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-slate-400">{s.fullName}</div>
                    {methods.map((m) => (
                      <button
                        key={m.path}
                        role="option"
                        aria-selected={m.path === path}
                        onClick={() => choose(m, entry.schema!)}
                        className={cx("flex w-full items-center gap-2 px-3 py-1.5 text-left", m.path === path ? "bg-indigo-500/10" : "hover:bg-slate-50 dark:hover:bg-white/[0.04]")}
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-xs text-slate-700 dark:text-slate-200">{m.name}</span>
                        <KindTag m={m} />
                      </button>
                    ))}
                  </div>
                ))}
              {entry.schema && !groups.length && <div className="px-3 py-4 text-xs text-slate-500">{q ? `No method matches “${q}”.` : "No services."}</div>}
            </div>
            {entry.schema && entry.at && (
              <div className="border-t border-slate-200 px-3 py-1.5 text-[10px] text-slate-400 dark:border-white/[0.08]">
                {source === "reflection" ? `From the server's reflection, ${timeAgo(entry.at)}${entry.cached ? " (remembered)" : ""}` : `From ${entry.schema.files.length} .proto file${entry.schema.files.length === 1 ? "" : "s"}`}
              </div>
            )}
          </div>
        </AnchoredPanel>
      )}
    </>
  );
}

const stripTime = (s: string) => s.replace(/"\d{4}-\d{2}-\d{2}T[^"]*Z"/g, '"T"').replace(/\s+/g, "");

/** The Message tab: JSON for the request message, an example, and stream controls. */
export function GrpcMessageTab() {
  const varIndex = useVarIndex();
  const request = useStore((s) => s.request);
  const patch = useStore((s) => s.patch);
  const grpc = useStore((s) => (s.grpc.ownerTabId === s.activeTabId ? s.grpc : null));
  const send = useStore((s) => s.grpcSend);
  const endStream = useStore((s) => s.grpcEndStream);
  const resolvedUrl = useResolvedUrl();
  const entry = useGrpcSchema(request, resolvedUrl);
  const path = request.grpc?.method ?? "";
  const m = entry.schema && path ? findMethod(entry.schema, path) : undefined;
  const kind = m ? callKind(m) : null;
  const message = request.grpc?.message ?? "";
  const [showFields, setShowFields] = useState(false);
  // Field-name and enum completions follow the method's message type.
  const completionTarget = useRef<{ schema: Schema; type: string } | null>(null);
  completionTarget.current = m && entry.schema ? { schema: entry.schema, type: m.input } : null;
  const completion = useMemo(() => [grpcMessageCompletion(() => completionTarget.current)], []);
  const setMessage = (v: string) => patch({ grpc: { ...useStore.getState().request.grpc, message: v } });
  const jsonError = useMemo(() => {
    if (!message.trim() || message.includes("{{")) return null;
    try {
      parseMessageJson(message);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }, [message]);
  const streaming = !!grpc && grpc.status === "streaming" && grpc.method === path;
  const canSend = streaming && !grpc!.halfClosed;

  return (
    <div className="flex h-full min-h-[14rem] flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
        {m ? (
          <>
            <span>
              Message <code className="font-mono text-slate-700 dark:text-slate-200">{m.input}</code>
            </span>
            <span className="text-slate-300 dark:text-slate-600">·</span>
            <span>{CALL_LABEL[kind!]}</span>
          </>
        ) : (
          <span>{path ? "Loading the method's definition…" : "Pick a method, then write its request message as JSON."}</span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {m && entry.schema && (
            <>
              <button onClick={() => setShowFields((v) => !v)} aria-pressed={showFields} className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-slate-100 dark:hover:bg-white/[0.06]">
                <FileCode2 size={12} /> Fields
              </button>
              <button
                onClick={() => setMessage(JSON.stringify(sampleMessage(entry.schema!, m.input), null, 2))}
                title="Fill in every field of the message (replaces what's here)"
                className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-slate-100 dark:hover:bg-white/[0.06]"
              >
                <Wand2 size={12} /> Example
              </button>
            </>
          )}
          <button
            onClick={() => {
              try {
                setMessage(formatMessageJson(message));
              } catch {
                /* the error is shown below */
              }
            }}
            disabled={!!jsonError || !message.trim()}
            className="rounded px-1.5 py-0.5 hover:bg-slate-100 disabled:opacity-40 dark:hover:bg-white/[0.06]"
          >
            Beautify
          </button>
        </div>
      </div>
      {showFields && m && entry.schema && (
        <pre className="max-h-48 overflow-auto rounded-md bg-slate-50 p-2 font-mono text-[11px] text-slate-600 dark:bg-white/[0.03] dark:text-slate-300">{describeMessage(entry.schema, m.input)}</pre>
      )}
      <div className="min-h-0 flex-1 overflow-hidden rounded-lg border border-slate-200 dark:border-white/[0.08]">
        <CodeEditor value={message} onChange={setMessage} lang="json" placeholder={'{\n  "name": "value"\n}'} variables={varIndex} extraExtensions={completion} />
      </div>
      {jsonError && <div className="text-[11px] text-rose-500">{jsonError}</div>}
      {(kind === "client" || kind === "bidi") && (
        <div className="flex items-center gap-2">
          {streaming ? (
            <>
              <Button variant="primary" onClick={() => void send()} disabled={!canSend || !!jsonError} className="px-3 py-1 text-xs">
                <Send size={13} /> Send
              </Button>
              <Button variant="subtle" onClick={() => void endStream()} disabled={!canSend} className="whitespace-nowrap px-3 py-1 text-xs" title="Tell the server you're done sending; it can still reply">
                <Square size={12} /> End streaming
              </Button>
              <span className="min-w-0 text-[11px] text-slate-500">{grpc!.halfClosed ? "You ended the stream." : "Send as many messages as you like (⌘↵)."}</span>
            </>
          ) : (
            <span className="text-[11px] text-slate-500">Invoke opens the stream; then send messages one at a time.</span>
          )}
        </div>
      )}
    </div>
  );
}

async function readFiles(list: FileList): Promise<ProtoFile[]> {
  const out: ProtoFile[] = [];
  for (const f of Array.from(list)) {
    const name = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    if (/\.(pb|protoset|desc|binpb|bin)$/i.test(f.name)) out.push({ name, content: "base64:" + toBase64(new Uint8Array(await f.arrayBuffer())) });
    else out.push({ name, content: await f.text() });
  }
  return out;
}

/** The Definition tab: server reflection, or .proto files saved with the request. */
export function GrpcDefinitionTab() {
  const request = useStore((s) => s.request);
  const patch = useStore((s) => s.patch);
  const resolvedUrl = useResolvedUrl();
  const entry = useGrpcSchema(request, resolvedUrl);
  const source = schemaSource(request);
  const files = request.grpc?.protoFiles ?? [];
  const fileInput = useRef<HTMLInputElement>(null);
  const [paste, setPaste] = useState<{ name: string; text: string } | null>(null);
  const setGrpc = (g: Partial<NonNullable<HttpRequest["grpc"]>>) => patch({ grpc: { ...useStore.getState().request.grpc, ...g } });
  const addFiles = (added: ProtoFile[]) => {
    const byName = new Map(files.map((f) => [f.name, f]));
    for (const f of added) byName.set(f.name, f);
    setGrpc({ protoFiles: [...byName.values()], source: "proto" });
  };
  const methods = entry.schema?.services.reduce((n, s) => n + s.methods.length, 0) ?? 0;

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Service definition">
        {(["reflection", "proto"] as const).map((v) => (
          <label key={v} className={cx("flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2", source === v ? "border-indigo-400 bg-indigo-500/5" : "border-slate-200 dark:border-white/10")}>
            <input type="radio" name="grpc-source" checked={source === v} onChange={() => setGrpc({ source: v })} className="mt-0.5 accent-indigo-500" />
            <span>
              <span className="block font-semibold text-slate-700 dark:text-slate-200">{v === "reflection" ? "Server reflection" : ".proto files"}</span>
              <span className="block text-[11px] text-slate-500">{v === "reflection" ? "Ask the server which services it has." : "Use files saved with this request."}</span>
            </span>
          </label>
        ))}
      </div>

      {source === "reflection" ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="subtle"
            onClick={() => void ensureSchema(useStore.getState().request, useStore.getState().activeVars(), true).catch(() => {})}
            disabled={entry.status === "loading" || !request.url.trim()}
            className="px-3 py-1 text-xs"
          >
            {entry.status === "loading" ? <Spinner className="h-3 w-3" /> : <RefreshCw size={12} />} {entry.schema ? "Refresh from the server" : "Load from the server"}
          </Button>
          {!request.url.trim() && <span className="text-slate-500">Enter the server address first.</span>}
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="subtle" onClick={() => fileInput.current?.click()} className="px-3 py-1 text-xs">
              <Plus size={12} /> Add files…
            </Button>
            <Button variant="ghost" onClick={() => setPaste({ name: files.length ? "service.proto" : "service.proto", text: "" })} className="px-3 py-1 text-xs">
              Paste a .proto
            </Button>
            <span className="text-[11px] text-slate-500">Add the file with the service and the files it imports (or a descriptor set from protoc -o / buf build -o).</span>
            <input
              ref={fileInput}
              type="file"
              multiple
              accept=".proto,.pb,.protoset,.desc,.binpb"
              className="hidden"
              aria-label="Choose .proto files"
              onChange={async (e) => {
                if (e.target.files?.length) addFiles(await readFiles(e.target.files));
                e.target.value = "";
              }}
            />
          </div>
          {paste && (
            <div className="space-y-2 rounded-lg border border-slate-200 p-2 dark:border-white/10">
              <input
                value={paste.name}
                onChange={(e) => setPaste({ ...paste, name: e.target.value })}
                aria-label="File name"
                placeholder="path/name.proto (as other files import it)"
                className="w-full rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-xs outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03]"
              />
              <textarea
                value={paste.text}
                onChange={(e) => setPaste({ ...paste, text: e.target.value })}
                aria-label="Proto text"
                rows={8}
                spellCheck={false}
                placeholder={'syntax = "proto3";\n\nservice Greeter {\n  rpc SayHello (HelloRequest) returns (HelloReply);\n}\n…'}
                className="w-full rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-xs outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03]"
              />
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setPaste(null)} className="px-3 py-1 text-xs">
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  disabled={!paste.text.trim() || !paste.name.trim()}
                  onClick={() => {
                    addFiles([{ name: paste.name.trim(), content: paste.text }]);
                    setPaste(null);
                  }}
                  className="px-3 py-1 text-xs"
                >
                  Add
                </Button>
              </div>
            </div>
          )}
          {files.length > 0 && (
            <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-white/[0.05] dark:border-white/10">
              {files.map((f) => (
                <li key={f.name} className="flex items-center gap-2 px-3 py-1.5">
                  <FileCode2 size={12} className="text-slate-400" />
                  <span className="min-w-0 flex-1 truncate font-mono text-slate-700 dark:text-slate-200">{f.name}</span>
                  <span className="text-[10px] text-slate-400">{f.content.startsWith("base64:") ? "descriptor set" : `${f.content.split("\n").length} lines`}</span>
                  <button onClick={() => setGrpc({ protoFiles: files.filter((x) => x !== f) })} aria-label={`Remove ${f.name}`} title="Remove" className="rounded p-0.5 text-slate-400 hover:bg-rose-500/10 hover:text-rose-500">
                    <X size={12} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {entry.status === "error" && <div className="rounded-md bg-rose-500/10 px-3 py-2 text-rose-600 dark:text-rose-400">{entry.error}</div>}
      {entry.schema && (
        <div className="space-y-1">
          <div className="text-[11px] text-slate-500">
            {entry.schema.services.length} service{entry.schema.services.length === 1 ? "" : "s"}, {methods} method{methods === 1 ? "" : "s"}
            {source === "reflection" && entry.at ? ` · read ${timeAgo(entry.at)}${entry.cached ? " (remembered from before)" : ""}` : ""}
          </div>
          <ul className="space-y-0.5 font-mono text-[11px] text-slate-600 dark:text-slate-300">
            {entry.schema.services.map((s) => (
              <li key={s.fullName}>
                {s.fullName} <span className="text-slate-400">— {s.methods.map((m) => m.name).join(", ")}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {source === "proto" && files.length > 0 && (
        <button onClick={() => setGrpc({ protoFiles: [] })} className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-rose-500">
          <Trash2 size={11} /> Remove all files
        </button>
      )}
    </div>
  );
}
