import { useEffect, useMemo, useState } from "react";
import { Check, Copy, Radio, Square, X } from "lucide-react";
import { useStore } from "../store";
import { mockStart, mockStatus, mockStop, type MockStatus } from "../lib/api";
import { mockRoutes } from "../lib/mockRoutes";
import { methodColor, statusColor } from "../lib/format";
import { BodyPortal, Button, EmptyState, Panel, cx } from "./ui";

/** Serve a collection's examples from a local mock server. */
export function MockServerModal({ collectionId, onClose }: { collectionId: string; onClose: () => void }) {
  const col = useStore((s) => s.collections.find((c) => c.id === collectionId));
  const routes = useMemo(() => (col ? mockRoutes(col) : []), [col]);
  const [port, setPort] = useState(3001);
  const [status, setStatus] = useState<MockStatus | null>(null);
  const [base, setBase] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Poll while open: running state and the request log.
  useEffect(() => {
    let alive = true;
    const tick = () => mockStatus().then((s) => alive && setStatus(s)).catch(() => {});
    tick();
    const t = setInterval(tick, 1000);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => {
      alive = false;
      clearInterval(t);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);
  useEffect(() => {
    if (status?.running && !base) setBase(`http://localhost:${status.port}`);
  }, [status, base]);

  const start = async () => {
    setError(null);
    try {
      setBase(await mockStart(port, routes));
      setStatus(await mockStatus());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const stop = async () => {
    await mockStop();
    setBase(null);
    setStatus(await mockStatus());
  };

  const running = !!status?.running;
  return (
    <BodyPortal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm" onClick={onClose}>
        <Panel className="flex h-[min(38rem,90vh)] w-[50rem] max-w-[95vw] flex-col p-0 shadow-2xl">
          <div onClick={(e) => e.stopPropagation()} className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center gap-3 border-b border-slate-200 px-4 py-3 dark:border-white/[0.08]">
              <Radio size={14} className={running ? "text-emerald-500" : "text-slate-400"} />
              <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">Mock server · {col?.name}</span>
              <button onClick={onClose} aria-label="Close mock server" className="ml-auto rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-white/[0.06]">
                <X size={16} />
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 px-4 py-3 text-xs dark:border-white/[0.08]">
              {running ? (
                <>
                  <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
                    <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" /> Running
                  </span>
                  <code className="rounded bg-slate-100 px-2 py-1 font-mono text-slate-700 dark:bg-white/[0.06] dark:text-slate-200">{base}</code>
                  <button
                    onClick={async () => {
                      await navigator.clipboard.writeText(base ?? "").catch(() => {});
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1200);
                    }}
                    className="flex items-center gap-1 text-indigo-500 hover:underline"
                  >
                    {copied ? <Check size={12} /> : <Copy size={12} />} Copy
                  </button>
                  <Button variant="subtle" onClick={stop} className="ml-auto px-2 py-1 text-xs">
                    <Square size={11} /> Stop
                  </Button>
                </>
              ) : (
                <>
                  <label className="flex items-center gap-1.5">
                    Port
                    <input
                      type="number"
                      min={1024}
                      max={65535}
                      value={port}
                      onChange={(e) => setPort(Math.max(1024, Math.min(65535, Math.round(Number(e.target.value) || 3001))))}
                      aria-label="Mock server port"
                      className="w-24 rounded-md border border-slate-200 bg-white px-2 py-1 text-right outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03]"
                    />
                  </label>
                  <Button variant="primary" onClick={start} disabled={routes.length === 0} className="px-3 py-1 text-xs">
                    Start mock server
                  </Button>
                  <span className="text-[11px] text-slate-400">Listens on this machine only (localhost).</span>
                  {error && <span className="basis-full text-[11px] text-rose-500">{error}</span>}
                </>
              )}
            </div>
            <div className="grid min-h-0 flex-1 gap-0 md:grid-cols-2">
              <section className="min-h-0 overflow-auto border-slate-200 p-3 md:border-r dark:border-white/[0.08]">
                <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">Routes from saved examples</div>
                {routes.length === 0 ? (
                  <EmptyState
                    title="No examples yet"
                    subtitle="Send a request from this collection, then use “Save as example” in the response bar. Each example becomes a mock route."
                  />
                ) : (
                  routes.map((r, i) => (
                    <div key={i} className="flex items-center gap-2 border-b border-slate-100 py-1.5 text-xs last:border-0 dark:border-white/[0.05]">
                      <span className={cx("w-14 shrink-0 font-mono text-[10px] font-bold", methodColor(r.method))}>{r.method}</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-slate-700 dark:text-slate-200" title={r.path}>
                        {r.path}
                      </span>
                      <span className="max-w-[8rem] truncate text-[11px] text-slate-400" title={r.name}>
                        {r.name}
                      </span>
                      <span className={cx("w-8 shrink-0 text-right font-mono font-semibold", statusColor(r.status))}>{r.status}</span>
                    </div>
                  ))
                )}
                {routes.length > 0 && (
                  <p className="mt-2 text-[11px] leading-snug text-slate-400">
                    Path parameters (<code>:id</code>, <code>{"{{id}}"}</code>) match any value. Several examples on one route? Pick
                    one with the <code>x-mock-response-name</code> or <code>x-mock-response-code</code> header.
                  </p>
                )}
              </section>
              <section className="min-h-0 overflow-auto p-3">
                <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">Requests received</div>
                {(status?.hits ?? []).length === 0 ? (
                  <div className="py-6 text-center text-[11px] text-slate-400">{running ? "Waiting for requests…" : "Start the server, then call it from Pulse or your app."}</div>
                ) : (
                  [...(status?.hits ?? [])].reverse().map((h, i) => (
                    <div key={i} className="flex items-center gap-2 border-b border-slate-100 py-1 font-mono text-[11px] last:border-0 dark:border-white/[0.05]">
                      <span className="shrink-0 text-slate-400">{new Date(h.at).toLocaleTimeString(undefined, { hour12: false })}</span>
                      <span className={cx("w-12 shrink-0 font-bold", methodColor(h.method))}>{h.method}</span>
                      <span className="min-w-0 flex-1 truncate text-slate-600 dark:text-slate-300">{h.path}</span>
                      <span className={cx("shrink-0 font-semibold", statusColor(h.status))}>{h.status}</span>
                    </div>
                  ))
                )}
              </section>
            </div>
          </div>
        </Panel>
      </div>
    </BodyPortal>
  );
}
