import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Terminal, Trash2, X } from "lucide-react";
import { useStore, type ConsoleEntry } from "../store";
import { IconButton, Segmented, cx, type SegOption } from "./ui";

type Filter = "all" | "requests" | "logs" | "errors";

const time = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });

const levelColor: Record<string, string> = {
  error: "text-rose-500",
  warn: "text-amber-500",
  info: "text-sky-500",
  log: "text-slate-500 dark:text-slate-400",
};

const statusColor = (s?: number) =>
  s == null ? "text-rose-500" : s >= 500 ? "text-rose-500" : s >= 400 ? "text-amber-500" : "text-emerald-500";

/** Title-bar button that opens the console; shows a dot when errors arrived. */
export function ConsoleToggle() {
  const open = useStore((s) => s.consoleOpen);
  const setOpen = useStore((s) => s.setConsoleOpen);
  const errors = useStore((s) => s.consoleEntries.filter((e) => e.level === "error").length);
  return (
    <IconButton
      onClick={() => setOpen(!open)}
      title="Console (⌘⌥C)"
      aria-label="Toggle console"
      aria-pressed={open}
      className={cx("relative", open && "bg-slate-100 text-slate-700 dark:bg-white/[0.06] dark:text-slate-200")}
    >
      <Terminal size={15} />
      {errors > 0 && !open && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-rose-500" />}
    </IconButton>
  );
}

/** The session console: requests sent and script logs, newest at the bottom. */
export function ConsolePanel() {
  const entries = useStore((s) => s.consoleEntries);
  const clear = useStore((s) => s.clearConsole);
  const setOpen = useStore((s) => s.setConsoleOpen);
  const [filter, setFilter] = useState<Filter>("all");
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const shown = useMemo(
    () =>
      entries.filter((e) =>
        filter === "all"
          ? true
          : filter === "requests"
            ? e.kind === "request"
            : filter === "logs"
              ? e.kind === "log"
              : e.level === "error",
      ),
    [entries, filter],
  );

  // Follow new entries while scrolled to the bottom (like a terminal).
  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown.length]);

  const counts = useMemo(
    () => ({
      requests: entries.filter((e) => e.kind === "request").length,
      errors: entries.filter((e) => e.level === "error").length,
    }),
    [entries],
  );
  const filters: SegOption<Filter>[] = [
    { value: "all", label: "All" },
    { value: "requests", label: "Requests", badge: counts.requests || undefined },
    { value: "logs", label: "Logs" },
    { value: "errors", label: "Errors", badge: counts.errors || undefined },
  ];

  const toggle = (id: number) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <section
      aria-label="Console"
      className="flex h-[34vh] min-h-[9rem] shrink-0 flex-col border-t border-slate-200 bg-white dark:border-white/[0.08] dark:bg-[#0e1118]"
    >
      <div className="flex items-center gap-2 border-b border-slate-100 px-3 py-1.5 dark:border-white/[0.06]">
        <Terminal size={13} className="text-slate-400" />
        <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">Console</span>
        <Segmented options={filters} value={filter} onChange={setFilter} />
        <div className="ml-auto flex items-center gap-1">
          <IconButton onClick={clear} title="Clear console" aria-label="Clear console">
            <Trash2 size={13} />
          </IconButton>
          <IconButton onClick={() => setOpen(false)} title="Close console" aria-label="Close console">
            <X size={14} />
          </IconButton>
        </div>
      </div>
      <div
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="min-h-0 flex-1 overflow-auto font-mono text-[11px] leading-relaxed"
      >
        {shown.length === 0 ? (
          <div className="px-3 py-6 text-center font-sans text-xs text-slate-400">
            {entries.length === 0
              ? "Requests you send and console.log output from scripts appear here."
              : "Nothing matches this filter."}
          </div>
        ) : (
          shown.map((e) => <Row key={e.id} e={e} open={expanded.has(e.id)} onToggle={() => toggle(e.id)} />)
        )}
      </div>
    </section>
  );
}

function Row({ e, open, onToggle }: { e: ConsoleEntry; open: boolean; onToggle: () => void }) {
  if (e.kind === "request") {
    return (
      <div className="border-b border-slate-100 dark:border-white/[0.04]">
        <button
          onClick={onToggle}
          className="flex w-full items-center gap-2 px-3 py-1 text-left hover:bg-slate-50 dark:hover:bg-white/[0.03]"
        >
          {open ? <ChevronDown size={12} className="shrink-0" /> : <ChevronRight size={12} className="shrink-0" />}
          <span className="shrink-0 text-slate-400">{time(e.at)}</span>
          <span className={cx("shrink-0 font-semibold", statusColor(e.status))}>{e.status ?? "ERR"}</span>
          <span className="min-w-0 flex-1 truncate text-slate-700 dark:text-slate-200">{e.text}</span>
          {e.timeMs != null && <span className="shrink-0 text-slate-400">{Math.round(e.timeMs)} ms</span>}
          {e.source && <span className="hidden shrink-0 truncate text-slate-400 sm:inline">{e.source}</span>}
        </button>
        {open && (
          <div className="grid gap-2 px-8 pb-2 lg:grid-cols-2">
            <Block title="Request" text={e.rawRequest || "(not captured)"} />
            <Block title={e.status != null ? "Response" : "Error"} text={e.rawResponse || "(empty)"} />
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="flex gap-2 border-b border-slate-100 px-3 py-0.5 dark:border-white/[0.04]">
      <span className="w-[12px] shrink-0" />
      <span className="shrink-0 text-slate-400">{time(e.at)}</span>
      <span className={cx("min-w-0 flex-1 whitespace-pre-wrap break-words", levelColor[e.level] ?? levelColor.log)}>{e.text}</span>
      {e.source && <span className="hidden shrink-0 truncate text-slate-400 sm:inline">{e.source}</span>}
    </div>
  );
}

function Block({ title, text }: { title: string; text: string }) {
  return (
    <div className="min-w-0">
      <div className="mb-0.5 font-sans text-[10px] font-semibold uppercase tracking-wide text-slate-400">{title}</div>
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-md bg-slate-50 p-2 text-slate-700 dark:bg-white/[0.03] dark:text-slate-300">
        {text}
      </pre>
    </div>
  );
}
