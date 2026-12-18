import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Check, Copy, Info, Network, Square, Trash2, XCircle } from "lucide-react";
import { useStore, type GrpcLogEntry, type GrpcState } from "../store";
import { formatBytes, formatMs } from "../lib/format";
import { explainError } from "../lib/netErrors";
import { CodeEditor } from "./CodeEditor";
import { Button, EmptyState, Spinner, cx } from "./ui";

/** What a status usually means, and what to try. */
const HINTS: Record<number, string> = {
  1: "The call was cancelled.",
  2: "The server failed with an error it didn't classify — check its logs.",
  3: "The server rejected the message. Check the fields and values (Message tab).",
  4: "No reply before the deadline. Raise the Deadline (next to the request tabs) or check the server.",
  5: "The server couldn't find what you asked for.",
  7: "You're not allowed to call this. Check the credentials in Auth or Metadata.",
  8: "The server is out of a resource (rate limit or quota) — try again later.",
  9: "The server isn't in a state to do this right now.",
  12: "The server doesn't have this method. Check the method, the address, and whether the .proto files match the server.",
  13: "The server hit an internal error — check its logs.",
  14: "The server couldn't be reached or closed the connection. Check the address, the port, and TLS (the lock before the address).",
  16: "The server needs credentials. Add them in Auth (e.g. a Bearer token) or as Metadata.",
};

const emptyGrpc: Partial<GrpcState> = { status: "idle", log: [], headers: [], trailers: [], error: null, code: null };

export function GrpcPanel() {
  const raw = useStore((s) => s.grpc);
  const activeTabId = useStore((s) => s.activeTabId);
  const cancel = useStore((s) => s.grpcCancel);
  const g = (raw.ownerTabId === activeTabId ? raw : { ...raw, ...emptyGrpc }) as GrpcState;
  const [tab, setTab] = useState<"response" | "metadata" | "timeline">("response");
  const [cleared, setCleared] = useState<number>(0);
  const live = g.status === "calling" || g.status === "streaming";
  const received = g.log.filter((e) => e.direction === "received");
  const sent = g.log.filter((e) => e.direction === "sent");
  const isStream = g.kind !== null && g.kind !== "unary";

  if (g.status === "idle" || (cleared && cleared === g.startedAt && !live)) {
    return (
      <EmptyState
        icon={<Network size={40} strokeWidth={1.3} />}
        title="gRPC"
        subtitle="Enter the server's address (like localhost:50051), pick a method — Pulse asks the server through reflection, or add .proto files in the Definition tab — then write the message and Invoke."
      />
    );
  }

  const ok = g.code === 0;
  const tabs = [
    { value: "response" as const, label: isStream ? `Messages${received.length ? ` (${received.length})` : ""}` : "Response" },
    { value: "metadata" as const, label: `Metadata${g.headers.length + g.trailers.length ? ` (${g.headers.length + g.trailers.length})` : ""}` },
    { value: "timeline" as const, label: "Timeline" },
  ];

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-slate-200 px-4 py-2.5 dark:border-white/[0.08]">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {live ? (
            <span className="flex items-center gap-1.5 text-sm font-semibold text-amber-500">
              {g.status === "streaming" ? <span className="h-2 w-2 animate-pulse rounded-full bg-amber-500" /> : <Spinner className="h-3.5 w-3.5" />}
              {g.status === "streaming" ? "Stream open" : "Calling…"}
            </span>
          ) : g.status === "error" ? (
            <span className="flex items-center gap-1.5 text-sm font-semibold text-rose-500">
              <XCircle size={15} /> Couldn't call
            </span>
          ) : (
            <span
              className={cx("rounded-md px-2 py-0.5 font-mono text-xs font-bold", ok ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" : "bg-rose-500/10 text-rose-600 dark:text-rose-400")}
              title={`gRPC status ${g.code}`}
            >
              {ok ? "OK" : `${g.code} ${g.statusName}`}
            </span>
          )}
          {g.ms !== null && !live && <span className="text-xs text-slate-500">{formatMs(g.ms)}</span>}
          {(received.length > 0 || sent.length > 0) && (
            <span className="text-xs text-slate-500">
              {sent.length} sent · {received.length} received
              {received.length > 0 && ` · ${formatBytes(received.reduce((n, e) => n + (e.size ?? 0), 0))}`}
            </span>
          )}
          {g.method && <span className="truncate font-mono text-[11px] text-slate-400">{g.method}</span>}
          <div className="ml-auto flex items-center gap-1">
            {live && (
              <Button variant="subtle" onClick={() => void cancel()} className="px-2.5 py-1 text-xs">
                <Square size={11} /> Cancel
              </Button>
            )}
            {!live && (
              <button onClick={() => setCleared(g.startedAt)} title="Clear" className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100 dark:hover:bg-white/[0.06]">
                <Trash2 size={12} /> Clear
              </button>
            )}
          </div>
        </div>
        {g.status === "error" && g.error && <ErrorBox raw={g.error} />}
        {g.status === "done" && !ok && g.code !== null && (
          <div className="mt-1.5 space-y-0.5 rounded-md bg-rose-500/10 px-2 py-1 text-[11px]">
            {g.statusMessage && <div className="whitespace-pre-wrap font-medium text-rose-600 dark:text-rose-400">{g.statusMessage}</div>}
            {HINTS[g.code] && <div className="text-slate-600 dark:text-slate-300">{HINTS[g.code]}</div>}
          </div>
        )}
      </div>
      {g.status !== "error" && (
        <>
          <div className="flex gap-1 border-b border-slate-200 px-3 py-1.5 dark:border-white/[0.08]">
            {tabs.map((t) => (
              <button
                key={t.value}
                onClick={() => setTab(t.value)}
                aria-pressed={tab === t.value}
                className={cx("rounded-md px-2 py-1 text-xs", tab === t.value ? "bg-indigo-500/10 font-medium text-indigo-600 dark:text-indigo-300" : "text-slate-500 hover:bg-slate-100 dark:hover:bg-white/[0.05]")}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            {tab === "response" && (isStream ? <MessageList log={g.log.filter((e) => e.direction !== "info")} live={live} /> : <UnaryView g={g} />)}
            {tab === "metadata" && <MetadataView g={g} />}
            {tab === "timeline" && <MessageList log={g.log} live={live} />}
          </div>
        </>
      )}
    </div>
  );
}

function ErrorBox({ raw }: { raw: string }) {
  const ex = explainError(raw);
  if (!ex) return <div className="mt-1.5 whitespace-pre-wrap rounded-md bg-rose-500/10 px-2 py-1 text-[11px] text-rose-600 dark:text-rose-400">{raw}</div>;
  return (
    <div className="mt-1.5 space-y-0.5 rounded-md bg-rose-500/10 px-2 py-1 text-[11px]">
      <div className="font-medium text-rose-600 dark:text-rose-400">{ex.title}</div>
      <div className="text-slate-600 dark:text-slate-300">{ex.hint}</div>
      <details className="text-slate-400">
        <summary className="cursor-pointer">Details</summary>
        <div className="whitespace-pre-wrap break-all font-mono">{raw}</div>
      </details>
    </div>
  );
}

function UnaryView({ g }: { g: GrpcState }) {
  const reply = g.log.find((e) => e.direction === "received");
  const bad = g.log.find((e) => e.direction === "error" && e.raw);
  if (reply) {
    return (
      <div className="h-full">
        <CodeEditor value={reply.text} lang="json" readOnly searchable />
      </div>
    );
  }
  if (bad) return <MessageList log={[bad]} live={false} />;
  if (g.status === "calling") return <div className="flex items-center gap-2 p-4 text-xs text-slate-500"><Spinner className="h-3.5 w-3.5" /> Waiting for the reply…</div>;
  return <div className="p-4 text-xs text-slate-500">{g.code === 0 ? "The server replied with no message." : "No reply message — see the status above."}</div>;
}

function Row({ e }: { e: GrpcLogEntry }) {
  const [open, setOpen] = useState(e.text.split("\n").length <= 14);
  const [copied, setCopied] = useState(false);
  const multi = e.text.includes("\n");
  const Icon = e.direction === "sent" ? ArrowUp : e.direction === "received" ? ArrowDown : e.direction === "error" ? XCircle : Info;
  return (
    <div className="group border-b border-slate-100 px-3 py-1.5 dark:border-white/[0.04]">
      <div className="flex items-center gap-2 text-[11px]">
        <Icon size={12} className={cx("shrink-0", e.direction === "sent" ? "text-indigo-400" : e.direction === "received" ? "text-emerald-500" : e.direction === "error" ? "text-rose-500" : "text-slate-400")} />
        <span className="w-16 shrink-0 font-mono text-slate-400">+{formatMs(e.ms)}</span>
        {!multi || !open ? (
          <button onClick={() => multi && setOpen(true)} className={cx("min-w-0 flex-1 truncate text-left font-mono", e.direction === "error" ? "text-rose-600 dark:text-rose-400" : "text-slate-700 dark:text-slate-200")}>
            {multi ? e.text.replace(/\s+/g, " ") : e.text}
          </button>
        ) : (
          <button onClick={() => setOpen(false)} className="min-w-0 flex-1 text-left text-slate-500">
            {e.direction === "sent" ? "Sent" : e.direction === "received" ? "Received" : "Message"}
          </button>
        )}
        {e.size !== undefined && <span className="shrink-0 text-slate-400">{formatBytes(e.size)}</span>}
        {(e.direction === "sent" || e.direction === "received") && (
          <button
            onClick={async () => {
              await navigator.clipboard.writeText(e.text).catch(() => {});
              setCopied(true);
              setTimeout(() => setCopied(false), 1000);
            }}
            title="Copy"
            aria-label="Copy message"
            className="shrink-0 rounded p-0.5 text-slate-400 opacity-0 hover:text-slate-600 group-hover:opacity-100"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        )}
      </div>
      {multi && open && <pre className="ml-[5.5rem] mt-1 overflow-x-auto rounded-md bg-slate-50 p-2 font-mono text-[11px] text-slate-700 dark:bg-white/[0.03] dark:text-slate-200">{e.text}</pre>}
      {e.raw && <div className="ml-[5.5rem] mt-1 break-all font-mono text-[10px] text-slate-400">base64: {e.raw.slice(0, 400)}{e.raw.length > 400 ? "…" : ""}</div>}
    </div>
  );
}

function MessageList({ log, live }: { log: GrpcLogEntry[]; live: boolean }) {
  const [q, setQ] = useState("");
  const shown = useMemo(() => (q.trim() ? log.filter((e) => e.text.toLowerCase().includes(q.trim().toLowerCase())) : log), [log, q]);
  return (
    <div className="flex h-full flex-col">
      {log.length > 6 && (
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter messages" aria-label="Filter messages" className="mx-3 my-2 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03]" />
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        {shown.map((e) => (
          <Row key={e.id} e={e} />
        ))}
        {!log.length && <div className="p-4 text-xs text-slate-500">{live ? "Waiting for messages…" : "No messages."}</div>}
      </div>
    </div>
  );
}

function MetadataTable({ title, rows, empty }: { title: string; rows: [string, string][]; empty: string }) {
  return (
    <div>
      <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">{title}</div>
      {rows.length ? (
        <table className="w-full text-xs">
          <tbody>
            {rows.map(([k, v], i) => (
              <tr key={i} className="border-b border-slate-100 dark:border-white/[0.04]">
                <td className="w-1/3 py-1 pr-3 align-top font-mono font-semibold text-slate-600 dark:text-slate-300">{k}</td>
                <td className="break-all py-1 font-mono text-slate-700 dark:text-slate-200">{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="text-xs text-slate-400">{empty}</div>
      )}
    </div>
  );
}

function MetadataView({ g }: { g: GrpcState }) {
  return (
    <div className="space-y-4 p-4">
      <MetadataTable title="Response headers" rows={g.headers} empty="None yet." />
      <MetadataTable title="Trailers" rows={g.trailers} empty={g.status === "done" ? "None." : "Sent when the call finishes."} />
      {g.open && (
        <div className="text-[11px] text-slate-500">
          {g.open.httpVersion} {g.open.tls ? "with TLS" : "plaintext"} to {g.open.remoteAddr} · connected in {formatMs(g.open.ms)}
        </div>
      )}
    </div>
  );
}
