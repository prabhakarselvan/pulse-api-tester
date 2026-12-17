import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Gauge, Play, Square, X } from "lucide-react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { flattenScopes, useStore } from "../store";
import { perfRequest, writeFile } from "../lib/api";
import { resolveRequestAuth } from "../lib/authResolve";
import { activeUsers, PerfRecorder, type PerfRequestRow, type PerfSummary } from "../lib/perf";
import { formatMs } from "../lib/format";
import type { CollectionItem, HttpRequest } from "../lib/types";
import { BodyPortal, Button, Panel, cx } from "./ui";

const MAX_USERS = 50;
const MAX_SECONDS = 600;

function requestsOf(items: CollectionItem[], out: { id: string; name: string; request: HttpRequest }[] = []) {
  for (const it of items) {
    if (it.kind === "request" && it.request) out.push({ id: it.id, name: it.name, request: it.request });
    if (it.children?.length) requestsOf(it.children, out);
  }
  return out;
}

/** A tiny line chart (no axes) for a per-second series. */
function Spark({ values, color, label }: { values: number[]; color: string; label: string }) {
  const w = 320;
  const h = 64;
  const max = Math.max(1, ...values);
  const pts = values.map((v, i) => `${(i / Math.max(1, values.length - 1)) * w},${h - (v / max) * (h - 6) - 3}`).join(" ");
  return (
    <figure className="min-w-0 flex-1">
      <figcaption className="mb-1 flex justify-between text-[10px] uppercase tracking-wider text-slate-400">
        <span>{label}</span>
        <span className="font-mono normal-case tracking-normal">max {Math.round(max)}</span>
      </figcaption>
      <svg viewBox={`0 0 ${w} ${h}`} className="h-16 w-full rounded-md bg-slate-50 dark:bg-white/[0.03]" preserveAspectRatio="none" role="img" aria-label={label}>
        {values.length > 1 && <polyline points={pts} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" />}
      </svg>
    </figure>
  );
}

/** Load-test a collection: virtual users loop over its requests for a while. */
export function PerfTestModal({ collectionId, onClose }: { collectionId: string; onClose: () => void }) {
  const col = useStore((s) => s.collections.find((c) => c.id === collectionId));
  const reqs = useMemo(() => (col ? requestsOf(col.items) : []), [col]);
  const [users, setUsers] = useState(10);
  const [seconds, setSeconds] = useState(30);
  const [ramp, setRamp] = useState(0);
  const [running, setRunning] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [summary, setSummary] = useState<PerfSummary | null>(null);
  const [series, setSeries] = useState<{ rps: number; errors: number; avg: number }[]>([]);
  const [rows, setRows] = useState<PerfRequestRow[]>([]);
  const [codes, setCodes] = useState<{ status: number; count: number }[]>([]);
  const [lastError, setLastError] = useState<string | null>(null);
  const [exported, setExported] = useState<string | null>(null);
  const stopRef = useRef(false);
  const recRef = useRef(new PerfRecorder());

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !running && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, running]);
  // Closing the dialog stops a run.
  useEffect(() => () => void (stopRef.current = true), []);

  const refresh = (ms: number) => {
    const rec = recRef.current;
    setElapsed(ms);
    setSummary(rec.summary(ms));
    setSeries(rec.timeline(ms / 1000));
    setRows(rec.byRequest());
    setCodes(rec.statusCounts());
  };

  const start = async () => {
    if (!col || !reqs.length) return;
    const st = useStore.getState();
    const vars = flattenScopes(st.scopesFor(col.id));
    // Inherited auth resolves once; keep-alive like a real client.
    const prepared = reqs.map((r) => ({
      name: r.name,
      request: { ...(r.request.auth.kind === "inherit" ? resolveRequestAuth(r.request, col, r.id) : r.request), reuseConnection: true },
    }));
    recRef.current = new PerfRecorder();
    stopRef.current = false;
    setLastError(null);
    setRunning(true);
    setExported(null);
    const t0 = performance.now();
    const endAt = t0 + seconds * 1000;
    const rampMs = ramp * 1000;
    const ticker = setInterval(() => refresh(performance.now() - t0), 1000);
    const vu = async (index: number) => {
      while (!stopRef.current && performance.now() < endAt) {
        if (index >= activeUsers(users, rampMs, performance.now() - t0)) {
          await new Promise((r) => setTimeout(r, 100));
          continue;
        }
        for (const r of prepared) {
          if (stopRef.current || performance.now() >= endAt) break;
          const s = performance.now();
          try {
            const res = await perfRequest(r.request, vars);
            if (res.error) setLastError(res.error);
            recRef.current.add({ t: s - t0, ms: res.ms, ok: !res.error && res.status < 400, status: res.status, name: r.name });
          } catch (e) {
            setLastError(e instanceof Error ? e.message : String(e));
            recRef.current.add({ t: s - t0, ms: performance.now() - s, ok: false, status: 0, name: r.name });
          }
        }
      }
    };
    await Promise.all(Array.from({ length: users }, (_, i) => vu(i)));
    clearInterval(ticker);
    refresh(Math.min(performance.now(), endAt) - t0);
    setRunning(false);
  };

  const exportResults = async () => {
    if (!summary || !col) return;
    const path = await saveDialog({ defaultPath: `${col.name} performance.json`, filters: [{ name: "JSON", extensions: ["json"] }] });
    if (!path) return;
    await writeFile(
      path,
      JSON.stringify(
        { collection: col.name, virtualUsers: users, durationSeconds: seconds, rampUpSeconds: ramp, summary, statusCodes: codes, perRequest: rows, perSecond: series },
        null,
        2,
      ),
    );
    setExported(path.split(/[\\/]/).pop() ?? path);
  };

  const num = (v: number, set: (n: number) => void, min: number, max: number) => (
    <input
      type="number"
      min={min}
      max={max}
      value={v}
      disabled={running}
      onChange={(e) => set(Math.max(min, Math.min(max, Math.round(Number(e.target.value) || min))))}
      className="w-20 rounded-md border border-slate-200 bg-white px-2 py-1 text-right text-xs outline-none focus:border-indigo-400 disabled:opacity-60 dark:border-white/10 dark:bg-white/[0.03]"
    />
  );
  const card = (label: string, value: string, tone?: string) => (
    <div className="rounded-lg border border-slate-200 px-3 py-2 dark:border-white/[0.07]">
      <div className="text-[10px] uppercase tracking-wider text-slate-400">{label}</div>
      <div className={cx("font-mono text-sm font-semibold tabular-nums text-slate-800 dark:text-slate-100", tone)}>{value}</div>
    </div>
  );

  return (
    <BodyPortal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm" onClick={running ? undefined : onClose}>
        <Panel className="flex h-[min(40rem,92vh)] w-[56rem] max-w-[96vw] flex-col p-0 shadow-2xl">
          <div onClick={(e) => e.stopPropagation()} className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center gap-3 border-b border-slate-200 px-4 py-3 dark:border-white/[0.08]">
              <Gauge size={14} className="text-indigo-400" />
              <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">Performance test · {col?.name}</span>
              <button onClick={() => { stopRef.current = true; onClose(); }} aria-label="Close performance test" className="ml-auto rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-white/[0.06]">
                <X size={16} />
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-4 border-b border-slate-200 px-4 py-3 text-xs text-slate-600 dark:border-white/[0.08] dark:text-slate-300">
              <label className="flex items-center gap-1.5">Virtual users {num(users, setUsers, 1, MAX_USERS)}</label>
              <label className="flex items-center gap-1.5">Duration {num(seconds, setSeconds, 5, MAX_SECONDS)} s</label>
              <label className="flex items-center gap-1.5">Ramp-up {num(ramp, setRamp, 0, MAX_SECONDS)} s</label>
              <span className="text-[11px] text-slate-400">{reqs.length} request{reqs.length === 1 ? "" : "s"} per loop</span>
              <span className="ml-auto flex items-center gap-2">
                {exported && <span className="text-[11px] text-emerald-500">Saved {exported}</span>}
                {summary && !running && (
                  <button onClick={exportResults} className="flex items-center gap-1 text-indigo-500 hover:underline" title="Export results (JSON)">
                    <Download size={13} /> Export
                  </button>
                )}
                {running ? (
                  <Button variant="subtle" onClick={() => (stopRef.current = true)} className="px-2 py-1 text-xs">
                    <Square size={11} /> Stop
                  </Button>
                ) : (
                  <Button variant="primary" onClick={() => void start()} disabled={!reqs.length} className="px-3 py-1 text-xs">
                    <Play size={11} /> Run
                  </Button>
                )}
              </span>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-auto p-4">
              {!summary ? (
                <div className="space-y-2 py-10 text-center text-xs text-slate-400">
                  <p>Each virtual user sends the collection's requests in order, again and again, until the time is up.</p>
                  <p>Scripts don't run and nothing is added to History. Only load-test servers you're allowed to.</p>
                </div>
              ) : (
                <>
                  {running && (
                    <div className="h-1 w-full overflow-hidden rounded bg-slate-100 dark:bg-white/[0.06]">
                      <div className="h-full bg-indigo-500 transition-all" style={{ width: `${Math.min(100, (elapsed / (seconds * 1000)) * 100)}%` }} />
                    </div>
                  )}
                  <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
                    {card("Requests", String(summary.total))}
                    {card("Throughput", `${summary.rps.toFixed(1)}/s`)}
                    {card("Average", formatMs(summary.avg))}
                    {card("p95", formatMs(summary.p95))}
                    {card("p99", formatMs(summary.p99))}
                    {card("Errors", `${(summary.errorRate * 100).toFixed(1)}%`, summary.errors ? "text-rose-500" : "text-emerald-500")}
                  </div>
                  <div className="flex flex-col gap-3 sm:flex-row">
                    <Spark values={series.map((b) => b.rps)} color="#6366f1" label="Requests per second" />
                    <Spark values={series.map((b) => b.avg)} color="#f59e0b" label="Average response time (ms)" />
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400">
                    <span>
                      min {formatMs(summary.min)} · p50 {formatMs(summary.p50)} · p90 {formatMs(summary.p90)} · max {formatMs(summary.max)}
                    </span>
                    <span className="flex flex-wrap gap-1.5" aria-label="Response codes">
                      {codes.map((c) => (
                        <span key={c.status} className={cx("rounded px-1.5 font-mono", c.status === 0 || c.status >= 400 ? "bg-rose-500/10 text-rose-500" : "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400")}>
                          {c.status === 0 ? "no response" : c.status} ×{c.count}
                        </span>
                      ))}
                    </span>
                  </div>
                  {lastError && (
                    <div className="truncate rounded-md bg-rose-500/10 px-2 py-1 text-[11px] text-rose-500" title={lastError}>
                      Last error: {lastError}
                    </div>
                  )}
                  <table className="w-full table-fixed text-left text-xs">
                    <thead className="text-[10px] uppercase tracking-wider text-slate-400">
                      <tr>
                        <th className="w-[46%] py-1 font-medium">Request</th>
                        <th className="py-1 text-right font-medium">Count</th>
                        <th className="py-1 text-right font-medium">Average</th>
                        <th className="py-1 text-right font-medium">p95</th>
                        <th className="py-1 text-right font-medium">Errors</th>
                      </tr>
                    </thead>
                    <tbody className="font-mono tabular-nums">
                      {rows.map((r) => (
                        <tr key={r.name} className="border-t border-slate-100 dark:border-white/[0.05]">
                          <td className="truncate py-1 font-sans text-slate-700 dark:text-slate-200">{r.name}</td>
                          <td className="py-1 text-right">{r.count}</td>
                          <td className="py-1 text-right">{formatMs(r.avg)}</td>
                          <td className="py-1 text-right">{formatMs(r.p95)}</td>
                          <td className={cx("py-1 text-right", r.errors ? "text-rose-500" : "text-slate-400")}>{r.errors}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              )}
            </div>
          </div>
        </Panel>
      </div>
    </BodyPortal>
  );
}
