import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, Copy, Info, Radio, Search, Send, Trash2, TriangleAlert } from "lucide-react";
import { explainError } from "../lib/netErrors";
import { useStore, type RequestMode, type RtMessage, type RtStatus } from "../store";
import { formatBytes, formatMs } from "../lib/format";
import { base64Bytes, encodeEvent, hexDump, hexToBase64, isBase64, parseArgs, parseSioPacket, SIO, sioNamespace, utf8OrNull } from "../lib/socketio";
import { EmptyState, cx } from "./ui";

const IDLE_RT = {
  status: "idle" as RtStatus,
  protocol: "",
  messages: [] as RtMessage[],
  open: null,
};

const PROTOCOL_LABEL: Record<RequestMode, string> = { http: "HTTP", ws: "WebSocket", sse: "SSE", socketio: "Socket.IO", mcp: "MCP", mqtt: "MQTT", grpc: "gRPC" };

/** Ack ids this session sent, so an ACK can name its event. */
const pendingAcks = new Map<number, string>();
let ackSeq = 0;

/** A connection error in plain words; the raw text is in the tooltip. */
function ErrorText({ error, className }: { error: string; className?: string }) {
  const ex = explainError(error);
  return (
    <span className={cx("truncate text-rose-500", className)} title={ex ? `${ex.hint}\n\n${error}` : error}>
      {ex ? `${ex.title} ${ex.hint}` : error}
    </span>
  );
}

export function RealtimePanel() {
  const rtRaw = useStore((s) => s.rt);
  const activeTabId = useStore((s) => s.activeTabId);
  const requestMode = useStore((s) => s.requestMode);
  const rtClear = useStore((s) => s.rtClear);
  const [filter, setFilter] = useState("");
  const [dir, setDir] = useState<"all" | "sent" | "received">("all");

  // The realtime connection is global/single; only show it on the tab that owns
  // it. Other tabs see a fresh idle console (and can start their own connection).
  const owned = rtRaw.ownerTabId === activeTabId;
  const rt = owned ? rtRaw : IDLE_RT;
  const sio = requestMode === "socketio" || rt.protocol === "Socket.IO";

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return rt.messages.filter((m) => (dir === "all" || m.direction === dir) && (!q || m.text.toLowerCase().includes(q) || !!m.topic?.toLowerCase().includes(q)));
  }, [rt.messages, filter, dir]);

  return (
    <div className="flex h-full flex-col">
      <StatusHeader status={rt.status} protocol={rt.protocol || PROTOCOL_LABEL[requestMode]} open={rt.open} onClear={rtClear} />
      {requestMode === "socketio" && <SocketIoSettings locked={rt.status === "open" || rt.status === "connecting"} />}
      {requestMode === "mqtt" && <MqttSettings locked={rt.status === "open" || rt.status === "connecting"} connected={rt.status === "open"} />}
      {rt.messages.length > 0 && (
        <div className="flex items-center gap-2 border-b border-slate-200 px-3 py-1.5 dark:border-white/[0.08]">
          <Search size={12} className="text-slate-400" />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter messages" aria-label="Filter messages" className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-slate-400" />
          {(["all", "sent", "received"] as const).map((d) => (
            <button key={d} onClick={() => setDir(d)} aria-pressed={dir === d} className={cx("rounded px-1.5 py-0.5 text-[11px] capitalize", dir === d ? "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300" : "text-slate-400 hover:text-slate-600")}>
              {d}
            </button>
          ))}
          {(filter || dir !== "all") && <span className="text-[11px] text-slate-400">{shown.length}/{rt.messages.length}</span>}
        </div>
      )}
      <div className="min-h-0 flex-1">
        {rt.messages.length === 0 ? (
          <EmptyState
            icon={<Radio size={40} strokeWidth={1.3} />}
            title={requestMode === "ws" ? "WebSocket console" : requestMode === "socketio" ? "Socket.IO console" : requestMode === "mqtt" ? "MQTT client" : "SSE stream"}
            subtitle={
              requestMode === "mqtt"
                ? "Enter a broker — mqtt://host:1883, mqtts://host:8883 or wss://host/mqtt — add topics to subscribe to, and hit Connect. Username and password come from the Auth tab (Basic)."
                : requestMode === "ws"
                ? "Enter a ws:// or wss:// URL and hit Connect. Messages stream here; send text, JSON or binary frames from the box below."
                : requestMode === "socketio"
                  ? "Enter the server URL (e.g. http://localhost:3000, or …/admin for a namespace) and hit Connect. Every event the server emits shows here; emit events from the box below."
                  : "Enter an http(s):// URL that returns text/event-stream and hit Connect. Events stream here as they arrive."
            }
          />
        ) : (
          <MessageLog messages={shown} sio={sio} />
        )}
      </div>
      {requestMode === "ws" && <SendBox disabled={rt.status !== "open"} />}
      {requestMode === "socketio" && <EmitBox disabled={rt.status !== "open"} />}
      {requestMode === "mqtt" && <PublishBox disabled={rt.status !== "open"} />}
    </div>
  );
}

const STATUS_STYLE: Record<RtStatus, { label: string; cls: string; dot: string }> = {
  idle: { label: "Idle", cls: "text-slate-400", dot: "bg-slate-400" },
  connecting: { label: "Connecting", cls: "text-amber-500", dot: "bg-amber-500 animate-pulse" },
  open: { label: "Connected", cls: "text-emerald-500", dot: "bg-emerald-500" },
  closed: { label: "Closed", cls: "text-slate-400", dot: "bg-slate-400" },
  error: { label: "Error", cls: "text-rose-500", dot: "bg-rose-500" },
};

function StatusHeader({
  status,
  protocol,
  open,
  onClear,
}: {
  status: RtStatus;
  protocol: string;
  open: ReturnType<typeof useStore.getState>["rt"]["open"];
  onClear: () => void;
}) {
  const st = STATUS_STYLE[status];
  const t = open?.timings;
  const tls = open?.network.tls;
  const remote = open?.network.connection.remoteAddr;
  return (
    <div className="border-b border-slate-200 px-4 py-2.5 dark:border-white/[0.08]">
      <div className="flex items-center gap-3">
        <span className={cx("flex items-center gap-1.5 text-sm font-semibold", st.cls)}>
          <span className={cx("h-2 w-2 rounded-full", st.dot)} />
          {st.label}
        </span>
        <span className="text-xs font-medium text-slate-500 dark:text-slate-400">{protocol}</span>
        {open?.status != null && <span className="font-mono text-xs text-slate-400">HTTP {open.status}</span>}
        <button
          onClick={onClear}
          title="Clear messages"
          className="no-drag ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-white/[0.06] dark:hover:text-slate-200"
        >
          <Trash2 size={12} /> Clear
        </button>
      </div>
      {t && (
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-400 dark:text-slate-500">
          <HandshakeStat label="DNS" value={formatMs(t.dnsMs)} />
          <HandshakeStat label="TCP" value={formatMs(t.tcpMs)} />
          {tls && <HandshakeStat label="TLS" value={formatMs(t.tlsMs)} />}
          <HandshakeStat label="handshake" value={formatMs(t.totalMs)} />
          {tls?.version && <HandshakeStat label="" value={tls.version} />}
          {remote && <HandshakeStat label="" value={remote} />}
        </div>
      )}
    </div>
  );
}

function HandshakeStat({ label, value }: { label: string; value: string }) {
  return (
    <span className="font-mono">
      {label && <span className="text-slate-400 dark:text-slate-500">{label} </span>}
      <span className="text-slate-500 dark:text-slate-300">{value}</span>
    </span>
  );
}

const field =
  "no-drag min-w-0 rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-[11px] text-slate-800 outline-none focus:border-indigo-400 disabled:opacity-60 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100";

function SocketIoSettings({ locked }: { locked: boolean }) {
  const request = useStore((s) => s.request);
  const patch = useStore((s) => s.patch);
  const o = request.socketIo ?? {};
  const set = (p: Partial<NonNullable<typeof request.socketIo>>) => patch({ socketIo: { ...o, ...p } });
  const authBad = !!o.auth?.trim() && (() => {
    try {
      const v = JSON.parse(o.auth!.replace(/\{\{[^{}]*\}\}/g, '""'));
      return typeof v !== "object" || v === null || Array.isArray(v);
    } catch {
      return true;
    }
  })();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-slate-200 px-3 py-2 text-[11px] text-slate-500 dark:border-white/[0.08] dark:text-slate-400" title={locked ? "Disconnect to change these" : undefined}>
      <label className="flex items-center gap-1.5">
        Namespace
        <input value={o.namespace ?? ""} onChange={(e) => set({ namespace: e.target.value })} disabled={locked} placeholder={sioNamespace(request.url)} aria-label="Socket.IO namespace" className={cx(field, "w-28")} />
      </label>
      <label className="flex items-center gap-1.5">
        Path
        <input value={o.path ?? ""} onChange={(e) => set({ path: e.target.value })} disabled={locked} placeholder="/socket.io" aria-label="Socket.IO handshake path" className={cx(field, "w-28")} />
      </label>
      <label className="flex items-center gap-1.5">
        Server
        <select value={o.version || "v4"} onChange={(e) => set({ version: e.target.value === "v4" ? "" : e.target.value })} disabled={locked} aria-label="Socket.IO version" className={cx(field, "font-sans")}>
          <option value="v4">Socket.IO 3 / 4</option>
          <option value="v2">Socket.IO 2</option>
        </select>
      </label>
      {(o.version ?? "") !== "v2" && (
        <label className="flex min-w-[14rem] flex-1 items-center gap-1.5">
          Auth
          <input value={o.auth ?? ""} onChange={(e) => set({ auth: e.target.value })} disabled={locked} placeholder='{"token": "{{token}}"}' aria-label="Socket.IO auth payload" className={cx(field, "flex-1", authBad && "border-rose-400")} />
        </label>
      )}
      {authBad && <span className="basis-full text-rose-500">Auth must be a JSON object, like {'{"token": "abc"}'}.</span>}
    </div>
  );
}

function MessageLog({ messages, sio }: { messages: RtMessage[]; sio: boolean }) {
  const endRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);

  useEffect(() => {
    if (atBottomRef.current) endRef.current?.scrollIntoView({ block: "end" });
  }, [messages]);

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  return (
    <div onScroll={onScroll} className="h-full overflow-auto px-2 py-1.5">
      {messages.length === 0 && <div className="py-6 text-center text-xs text-slate-400">No messages match.</div>}
      {messages.map((m) => (
        <MessageRow key={m.id} msg={m} sio={sio} />
      ))}
      <div ref={endRef} />
    </div>
  );
}

const DIR_META = {
  sent: { icon: ArrowUp, cls: "text-indigo-500" },
  received: { icon: ArrowDown, cls: "text-emerald-500" },
  info: { icon: Info, cls: "text-slate-400" },
  error: { icon: TriangleAlert, cls: "text-rose-500" },
  system: { icon: Info, cls: "text-slate-400" },
} as const;

function fmtTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

const jsonOf = (s: string): unknown => {
  const t = s.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
};

const compact = (v: unknown) => (typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v));

/** What a Socket.IO packet means, for the log. */
function describeSio(raw: string, direction: RtMessage["direction"]): { badge: string; tone: string; body: string; json?: unknown } | null {
  const p = parseSioPacket(raw);
  if (!p) return null;
  const ns = p.nsp !== "/" ? ` ${p.nsp}` : "";
  switch (p.type) {
    case SIO.CONNECT:
      return direction === "sent"
        ? { badge: "connect", tone: "text-slate-500", body: `Joining namespace ${p.nsp}${p.data ? " with auth" : ""}` }
        : { badge: "connected", tone: "text-emerald-600 dark:text-emerald-400", body: `Joined namespace ${p.nsp}${(p.data as { sid?: string })?.sid ? ` (sid ${(p.data as { sid: string }).sid})` : ""}` };
    case SIO.DISCONNECT:
      return { badge: "disconnect", tone: "text-slate-500", body: `Left namespace ${p.nsp}` };
    case SIO.CONNECT_ERROR:
      return { badge: "refused", tone: "text-rose-500", body: `The server refused namespace ${p.nsp}: ${(p.data as { message?: string })?.message ?? compact(p.data)}` };
    case SIO.EVENT:
    case SIO.BINARY_EVENT: {
      const arr = Array.isArray(p.data) ? p.data : [];
      const [name, ...args] = arr;
      if (direction === "sent" && p.id !== null) pendingAcks.set(p.id, String(name));
      const ack = p.id !== null ? (direction === "sent" ? ` · waiting for ack #${p.id}` : ` · server asks for ack #${p.id}`) : "";
      const bin = p.attachments ? ` · ${p.attachments} binary attachment${p.attachments === 1 ? "" : "s"} follow` : "";
      return { badge: String(name ?? "event"), tone: direction === "sent" ? "text-indigo-600 dark:text-indigo-300" : "text-emerald-600 dark:text-emerald-400", body: `${args.map(compact).join(", ")}${ack}${bin}${ns ? ` ·${ns}` : ""}`, json: args.length === 1 ? args[0] : args.length ? args : undefined };
    }
    case SIO.ACK:
    case SIO.BINARY_ACK: {
      const ev = p.id !== null ? pendingAcks.get(p.id) : undefined;
      return { badge: `ack #${p.id ?? "?"}`, tone: "text-amber-600 dark:text-amber-400", body: `${ev ? `for “${ev}”: ` : ""}${Array.isArray(p.data) ? p.data.map(compact).join(", ") : compact(p.data)}`, json: p.data };
    }
  }
  return null;
}

function MessageRow({ msg, sio }: { msg: RtMessage; sio: boolean }) {
  const meta = DIR_META[msg.direction];
  const Icon = meta.icon;
  const muted = msg.direction === "system" || msg.direction === "info";
  const isData = msg.direction === "sent" || msg.direction === "received";
  const [view, setView] = useState<"text" | "pretty" | "hex" | "base64" | "utf8">(msg.binary ? "hex" : "text");
  const [copied, setCopied] = useState(false);
  const event = useMemo(() => (sio && isData && !msg.binary ? describeSio(msg.text, msg.direction) : null), [sio, isData, msg]);
  const json = useMemo(() => (isData && !msg.binary ? (event ? event.json : jsonOf(msg.text)) : undefined), [isData, msg, event]);
  const bytes = useMemo(() => (msg.binary && msg.base64 !== undefined ? base64Bytes(msg.base64) : null), [msg]);
  const utf8 = useMemo(() => (bytes ? utf8OrNull(bytes) : null), [bytes]);

  let body: string;
  if (msg.binary) {
    body = !bytes ? msg.text : view === "base64" ? msg.base64! : view === "utf8" ? (utf8 ?? "(not valid UTF-8 text)") : hexDump(bytes);
  } else if (view === "pretty" && json !== undefined) {
    body = JSON.stringify(json, null, 2);
  } else {
    body = event ? event.body : msg.text;
  }
  const copyText = msg.binary ? (msg.base64 ?? msg.text) : msg.text;
  const tab = (v: typeof view, label: string) => (
    <button key={v} onClick={() => setView(v)} aria-pressed={view === v} className={cx("rounded px-1 text-[10px]", view === v ? "bg-slate-200 text-slate-700 dark:bg-white/10 dark:text-slate-200" : "text-slate-400 hover:text-slate-600")}>
      {label}
    </button>
  );

  return (
    <div className="group flex gap-2 rounded px-2 py-1 hover:bg-slate-50 dark:hover:bg-white/[0.02]">
      <Icon size={13} className={cx("mt-0.5 shrink-0", meta.cls)} />
      <div className="min-w-0 flex-1">
        {(event || msg.binary || json !== undefined || msg.topic) && (
          <div className="mb-0.5 flex flex-wrap items-center gap-1.5">
            {msg.topic && <span className="rounded bg-sky-500/10 px-1.5 font-mono text-[11px] font-semibold text-sky-700 dark:text-sky-300">{msg.topic}</span>}
            {msg.topic && !!msg.qos && <span className="text-[10px] text-slate-400">QoS {msg.qos}</span>}
            {msg.retain && <span className="rounded bg-amber-500/10 px-1 text-[10px] font-semibold text-amber-600 dark:text-amber-400">retained</span>}
            {event && <span className={cx("rounded bg-slate-100 px-1.5 font-mono text-[11px] font-semibold dark:bg-white/[0.06]", event.tone)}>{event.badge}</span>}
            {msg.binary && <span className="rounded bg-violet-500/10 px-1.5 text-[10px] font-semibold uppercase tracking-wide text-violet-600 dark:text-violet-300">binary</span>}
            {msg.binary && bytes && [tab("hex", "Hex"), tab("base64", "Base64"), tab("utf8", "Text")]}
            {!msg.binary && json !== undefined && [tab("text", event ? "Compact" : "Raw"), tab("pretty", "Pretty")]}
          </div>
        )}
        <pre className={cx("whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed", muted ? "text-slate-400 dark:text-slate-500" : "text-slate-700 dark:text-slate-200")}>{body}</pre>
      </div>
      <span className="flex shrink-0 items-start gap-2 whitespace-nowrap font-mono text-[10px] text-slate-300 dark:text-slate-600">
        {isData && (
          <button
            onClick={async () => {
              await navigator.clipboard.writeText(copyText).catch(() => {});
              setCopied(true);
              setTimeout(() => setCopied(false), 1000);
            }}
            className="text-slate-400 opacity-0 hover:text-slate-600 focus:opacity-100 group-hover:opacity-100"
            aria-label="Copy message"
            title={msg.binary ? "Copy as base64" : "Copy"}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
          </button>
        )}
        {msg.bytes != null && <span>{formatBytes(msg.bytes)}</span>}
        {fmtTime(msg.at)}
      </span>
    </div>
  );
}

type SendFormat = "text" | "json" | "base64" | "hex";
const FORMAT_HINT: Record<SendFormat, string> = {
  text: "Message to send (Enter to send, Shift+Enter for newline)",
  json: '{"type": "subscribe"} — checked before sending',
  base64: "Base64 bytes, sent as a binary frame",
  hex: "Hex bytes like 01 ff a0, sent as a binary frame",
};

function SendBox({ disabled }: { disabled: boolean }) {
  const rtSend = useStore((s) => s.rtSend);
  const [text, setText] = useState("");
  const [format, setFormat] = useState<SendFormat>("text");
  const [error, setError] = useState<string | null>(null);

  const doSend = () => {
    if (disabled || !text) return;
    setError(null);
    if (format === "json") {
      try {
        JSON.parse(text);
      } catch (e) {
        setError(`Not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      void rtSend(text);
    } else if (format === "base64") {
      if (!isBase64(text)) {
        setError("That isn't valid base64.");
        return;
      }
      void rtSend(text.replace(/\s/g, ""), true);
    } else if (format === "hex") {
      const b64 = hexToBase64(text);
      if (b64 === null) {
        setError("Hex needs pairs of 0-9 / a-f digits (spaces allowed).");
        return;
      }
      void rtSend(b64, true);
    } else {
      void rtSend(text);
    }
    setText("");
  };

  return (
    <div className="border-t border-slate-200 p-2 dark:border-white/[0.08]">
      <div className="mb-1.5 flex items-center gap-1 text-[11px]">
        {(["text", "json", "base64", "hex"] as const).map((f) => (
          <button key={f} onClick={() => setFormat(f)} aria-pressed={format === f} className={cx("rounded px-2 py-0.5", format === f ? "bg-indigo-500/10 font-medium text-indigo-600 dark:text-indigo-300" : "text-slate-500 hover:bg-slate-100 dark:hover:bg-white/[0.05]")}>
            {f === "text" ? "Text" : f === "json" ? "JSON" : f === "base64" ? "Binary (Base64)" : "Binary (Hex)"}
          </button>
        ))}
        {error && <ErrorText error={error} className="ml-2" />}
      </div>
      <div className="flex items-end gap-2">
        <textarea
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              doSend();
            }
          }}
          disabled={disabled}
          placeholder={disabled ? "Connect to send messages…" : FORMAT_HINT[format]}
          aria-label="Message to send"
          rows={2}
          spellCheck={false}
          className="no-drag min-h-0 flex-1 resize-none rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-[12px] text-slate-800 outline-none placeholder:text-slate-400 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-50 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100 dark:placeholder:text-slate-500"
        />
        <button onClick={doSend} disabled={disabled || !text} className="no-drag inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white transition hover:bg-indigo-600 disabled:opacity-40">
          <Send size={14} /> Send
        </button>
      </div>
    </div>
  );
}

function EmitBox({ disabled }: { disabled: boolean }) {
  const rtSend = useStore((s) => s.rtSend);
  const request = useStore((s) => s.request);
  const activeVars = useStore((s) => s.activeVars);
  const [event, setEvent] = useState("message");
  const [args, setArgs] = useState("");
  const [ack, setAck] = useState(false);
  const [spread, setSpread] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const emit = () => {
    if (disabled || !event.trim()) return;
    const parsed = parseArgs(args, spread);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    const vars = activeVars();
    const url = request.url.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (m, k: string) => vars[k] ?? m);
    const ackId = ack ? ++ackSeq : undefined;
    void rtSend(encodeEvent(sioNamespace(url, request.socketIo), event.trim(), parsed.args, ackId));
    setError(null);
  };

  return (
    <div className="border-t border-slate-200 p-2 dark:border-white/[0.08]">
      <div className="mb-1.5 flex flex-wrap items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400">
        <label className="flex items-center gap-1.5">
          Event
          <input value={event} onChange={(e) => setEvent(e.target.value)} disabled={disabled} aria-label="Event name" className={cx(field, "w-40")} />
        </label>
        <label className="flex cursor-pointer items-center gap-1">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="accent-indigo-500" /> Ask for an ack
        </label>
        <label className="flex cursor-pointer items-center gap-1" title="Treat a JSON array as several arguments instead of one">
          <input type="checkbox" checked={spread} onChange={(e) => setSpread(e.target.checked)} className="accent-indigo-500" /> Several arguments
        </label>
        {error && <ErrorText error={error} />}
      </div>
      <div className="flex items-end gap-2">
        <textarea
          value={args}
          onChange={(e) => {
            setArgs(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              emit();
            }
          }}
          disabled={disabled}
          placeholder={disabled ? "Connect to emit events…" : spread ? '["first", {"second": 2}]' : 'Argument: JSON like {"text": "hi"}, or plain text (optional)'}
          aria-label="Event arguments"
          rows={2}
          spellCheck={false}
          className="no-drag min-h-0 flex-1 resize-none rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-[12px] text-slate-800 outline-none placeholder:text-slate-400 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-50 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100 dark:placeholder:text-slate-500"
        />
        <button onClick={emit} disabled={disabled || !event.trim()} className="no-drag inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white transition hover:bg-indigo-600 disabled:opacity-40">
          <Send size={14} /> Emit
        </button>
      </div>
    </div>
  );
}

function MqttSettings({ locked, connected }: { locked: boolean; connected: boolean }) {
  const request = useStore((s) => s.request);
  const patch = useStore((s) => s.patch);
  const mqttAction = useStore((s) => s.mqttAction);
  const o = request.mqtt ?? {};
  const subs = o.subscriptions ?? [];
  const set = (p: Partial<NonNullable<typeof request.mqtt>>) => patch({ mqtt: { ...o, ...p } });
  const [topic, setTopic] = useState("");
  const [qos, setQos] = useState(0);
  const add = () => {
    const t = topic.trim();
    if (!t) return;
    if (!subs.some((x) => x.topic === t)) set({ subscriptions: [...subs, { topic: t, qos }] });
    if (connected) void mqttAction({ kind: "subscribe", topic: t, qos });
    setTopic("");
  };
  return (
    <div className="space-y-1.5 border-b border-slate-200 px-3 py-2 text-[11px] text-slate-500 dark:border-white/[0.08] dark:text-slate-400">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5" title={locked ? "Disconnect to change these" : undefined}>
        <label className="flex items-center gap-1.5">
          Client ID
          <input value={o.clientId ?? ""} onChange={(e) => set({ clientId: e.target.value })} disabled={locked} placeholder="random" aria-label="MQTT client ID" className={cx(field, "w-36")} />
        </label>
        <label className="flex items-center gap-1.5">
          Keep alive
          <input type="number" min={5} max={65535} value={o.keepAliveSecs || 60} onChange={(e) => set({ keepAliveSecs: Math.max(5, Math.min(65535, Math.round(Number(e.target.value) || 60))) })} disabled={locked} aria-label="MQTT keep alive seconds" className={cx(field, "w-16 text-right")} />s
        </label>
        <label className="flex cursor-pointer items-center gap-1" title="Keep subscriptions and queued QoS 1/2 messages between connections (needs a fixed client ID)">
          <input type="checkbox" checked={!!o.persistentSession} onChange={(e) => set({ persistentSession: e.target.checked })} disabled={locked} className="accent-indigo-500" /> Persistent session
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span>Subscriptions</span>
        {subs.map((sub) => (
          <span key={sub.topic} className="flex items-center gap-1 rounded-md bg-sky-500/10 px-1.5 py-0.5 font-mono text-sky-700 dark:text-sky-300">
            {sub.topic}
            <span className="text-[10px] text-slate-400">Q{sub.qos}</span>
            <button
              onClick={() => {
                set({ subscriptions: subs.filter((x) => x.topic !== sub.topic) });
                if (connected) void mqttAction({ kind: "unsubscribe", topic: sub.topic });
              }}
              aria-label={`Unsubscribe from ${sub.topic}`}
              className="text-slate-400 hover:text-rose-500"
            >
              ×
            </button>
          </span>
        ))}
        <input
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          placeholder="sensors/+/temperature or #"
          aria-label="Topic to subscribe to"
          className={cx(field, "w-48")}
        />
        <select value={qos} onChange={(e) => setQos(Number(e.target.value))} aria-label="Subscription QoS" className={cx(field, "font-sans")}>
          <option value={0}>QoS 0</option>
          <option value={1}>QoS 1</option>
          <option value={2}>QoS 2</option>
        </select>
        <button onClick={add} className="rounded px-1.5 text-indigo-500 hover:bg-indigo-500/10">
          Subscribe
        </button>
      </div>
    </div>
  );
}

function PublishBox({ disabled }: { disabled: boolean }) {
  const mqttAction = useStore((s) => s.mqttAction);
  const [topic, setTopic] = useState("");
  const [payload, setPayload] = useState("");
  const [qos, setQos] = useState(0);
  const [retain, setRetain] = useState(false);
  const [format, setFormat] = useState<SendFormat>("text");
  const [error, setError] = useState<string | null>(null);
  const publish = () => {
    if (disabled) return;
    const t = topic.trim();
    if (!t || /[+#]/.test(t)) {
      setError("Publish to a topic without wildcards (+ or #).");
      return;
    }
    let body = payload;
    let b64 = false;
    if (format === "json") {
      try {
        JSON.parse(payload);
      } catch (e) {
        setError(`Not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
    } else if (format === "base64") {
      if (!isBase64(payload)) {
        setError("That isn't valid base64.");
        return;
      }
      body = payload.replace(/\s/g, "");
      b64 = true;
    } else if (format === "hex") {
      const v = hexToBase64(payload);
      if (v === null) {
        setError("Hex needs pairs of 0-9 / a-f digits (spaces allowed).");
        return;
      }
      body = v;
      b64 = true;
    }
    setError(null);
    void mqttAction({ kind: "publish", topic: t, payload: body, qos, retain, base64: b64 });
  };
  return (
    <div className="border-t border-slate-200 p-2 dark:border-white/[0.08]">
      <div className="mb-1.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
        <input value={topic} onChange={(e) => setTopic(e.target.value)} disabled={disabled} placeholder="Topic to publish to" aria-label="Publish topic" className={cx(field, "w-56")} />
        <select value={qos} onChange={(e) => setQos(Number(e.target.value))} disabled={disabled} aria-label="Publish QoS" className={cx(field, "font-sans")}>
          <option value={0}>QoS 0</option>
          <option value={1}>QoS 1</option>
          <option value={2}>QoS 2</option>
        </select>
        <label className="flex cursor-pointer items-center gap-1">
          <input type="checkbox" checked={retain} onChange={(e) => setRetain(e.target.checked)} className="accent-indigo-500" /> Retain
        </label>
        {(["text", "json", "base64", "hex"] as const).map((f) => (
          <button key={f} onClick={() => setFormat(f)} aria-pressed={format === f} className={cx("rounded px-1.5 py-0.5", format === f ? "bg-indigo-500/10 font-medium text-indigo-600 dark:text-indigo-300" : "hover:bg-slate-100 dark:hover:bg-white/[0.05]")}>
            {f === "text" ? "Text" : f === "json" ? "JSON" : f === "base64" ? "Base64" : "Hex"}
          </button>
        ))}
        {error && <ErrorText error={error} />}
      </div>
      <div className="flex items-end gap-2">
        <textarea
          value={payload}
          onChange={(e) => {
            setPayload(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              publish();
            }
          }}
          disabled={disabled}
          placeholder={disabled ? "Connect to publish…" : FORMAT_HINT[format]}
          aria-label="Message payload"
          rows={2}
          spellCheck={false}
          className="no-drag min-h-0 flex-1 resize-none rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-[12px] text-slate-800 outline-none placeholder:text-slate-400 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-50 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100 dark:placeholder:text-slate-500"
        />
        <button onClick={publish} disabled={disabled || !topic.trim()} className="no-drag inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white transition hover:bg-indigo-600 disabled:opacity-40">
          <Send size={14} /> Publish
        </button>
      </div>
    </div>
  );
}
