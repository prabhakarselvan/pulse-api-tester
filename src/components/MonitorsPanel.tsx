import { useState } from "react";
import { Activity, Bell, BellOff, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useStore, type Monitor, type MonitorResult } from "../store";
import { formatMs, statusColor, timeAgo } from "../lib/format";
import { IconButton, cx } from "./ui";

function Spark({ values }: { values: number[] }) {
  if (values.length < 2) return <div className="h-5" />;
  const w = 80;
  const h = 20;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * w;
      const y = h - ((v - min) / span) * h;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="h-5 w-20 text-indigo-500">
      <polyline
        points={pts}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function certColor(days: number): string {
  if (days < 0) return "text-rose-500";
  if (days < 14) return "text-rose-500";
  if (days < 30) return "text-amber-500";
  return "text-slate-400";
}

const INTERVALS: { sec: number; label: string }[] = [
  { sec: 60, label: "every minute" },
  { sec: 300, label: "every 5 min" },
  { sec: 900, label: "every 15 min" },
  { sec: 1800, label: "every 30 min" },
  { sec: 3600, label: "every hour" },
];
const intervalLabel = (sec: number) => INTERVALS.find((i) => i.sec === sec)?.label ?? `every ${Math.round(sec / 60)} min`;
const small =
  "no-drag min-w-0 rounded-md border border-slate-200 bg-white px-1.5 py-1 text-[11px] text-slate-700 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-[#141922] dark:text-slate-200";

export function MonitorsPanel() {
  const monitors = useStore((s) => s.monitors);
  const results = useStore((s) => s.monitorResults);
  const addMonitor = useStore((s) => s.addMonitor);
  const addCollectionMonitor = useStore((s) => s.addCollectionMonitor);
  const removeMonitor = useStore((s) => s.removeMonitor);
  const checkMonitor = useStore((s) => s.checkMonitor);
  const collections = useStore((s) => s.collections);
  const envs = useStore((s) => s.envs);
  const [kind, setKind] = useState<"url" | "collection">("url");
  const [url, setUrl] = useState("");
  const [colId, setColId] = useState("");
  const [interval, setIntervalSec] = useState(60);
  const [env, setEnv] = useState<string>("__active");
  const [notify, setNotify] = useState(true);

  const add = () => {
    if (kind === "url") {
      if (url.trim()) {
        addMonitor(url.trim(), interval);
        setUrl("");
      }
    } else {
      const id = colId || collections[0]?.id;
      if (!id) return;
      addCollectionMonitor(id, interval, env === "__active" ? undefined : env === "__none" ? null : env, notify);
    }
  };

  return (
    <div className="space-y-2 p-2">
      <div className="space-y-1.5 rounded-lg border border-slate-200 bg-white p-2 dark:border-white/[0.08] dark:bg-white/[0.02]">
        <div className="flex items-center gap-1 text-[11px]">
          {(["url", "collection"] as const).map((k) => (
            <button key={k} onClick={() => setKind(k)} aria-pressed={kind === k} className={cx("rounded px-2 py-0.5", kind === k ? "bg-indigo-500/10 font-medium text-indigo-600 dark:text-indigo-300" : "text-slate-500 hover:bg-slate-100 dark:hover:bg-white/[0.05]")}>
              {k === "url" ? "Endpoint" : "Collection"}
            </button>
          ))}
        </div>
        <div className="flex gap-1.5">
          {kind === "url" ? (
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") add();
              }}
              placeholder="https://api.example.com/health"
              aria-label="Endpoint to monitor"
              spellCheck={false}
              className="no-drag min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-[11px] text-slate-700 outline-none placeholder:text-slate-400 focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-200"
            />
          ) : (
            <select value={colId || collections[0]?.id || ""} onChange={(e) => setColId(e.target.value)} aria-label="Collection to monitor" className={cx(small, "flex-1")} disabled={!collections.length}>
              {!collections.length && <option value="">No collections yet</option>}
              {collections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          )}
          <IconButton onClick={add} title="Add monitor" aria-label="Add monitor">
            <Plus size={14} />
          </IconButton>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
          <select value={interval} onChange={(e) => setIntervalSec(Number(e.target.value))} aria-label="How often" className={small}>
            {INTERVALS.map((i) => (
              <option key={i.sec} value={i.sec}>
                {i.label}
              </option>
            ))}
          </select>
          {kind === "collection" && (
            <>
              <select value={env} onChange={(e) => setEnv(e.target.value)} aria-label="Environment for the runs" className={cx(small, "max-w-[9rem]")}>
                <option value="__active">Active environment</option>
                <option value="__none">No environment</option>
                {envs.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
              <label className="flex cursor-pointer items-center gap-1">
                <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} className="accent-indigo-500" /> Notify
              </label>
            </>
          )}
        </div>
      </div>

      {monitors.length === 0 ? (
        <div className="flex flex-col items-center py-8 text-center">
          <Activity size={26} strokeWidth={1.3} className="mb-2 text-slate-300 dark:text-slate-600" />
          <div className="text-xs font-medium text-slate-600 dark:text-slate-300">No monitors</div>
          <div className="mt-1 max-w-[14rem] text-[11px] text-slate-400 dark:text-slate-500">
            Watch an endpoint's uptime, latency and certificate expiry, or run a whole collection — its scripts and tests — on a
            schedule while Pulse is open.
          </div>
        </div>
      ) : (
        <div className="space-y-1.5">
          {monitors.map((m) =>
            m.kind === "collection" ? (
              <CollectionMonitorRow key={m.id} monitor={m} result={results[m.id]} onRemove={() => removeMonitor(m.id)} onCheck={() => checkMonitor(m.id)} />
            ) : (
              <MonitorRow key={m.id} monitor={m} result={results[m.id]} onRemove={() => removeMonitor(m.id)} onCheck={() => checkMonitor(m.id)} />
            ),
          )}
        </div>
      )}
    </div>
  );
}

function CollectionMonitorRow({ monitor, result, onRemove, onCheck }: { monitor: Monitor; result?: MonitorResult; onRemove: () => void; onCheck: () => void }) {
  const col = useStore((s) => s.collections.find((c) => c.id === monitor.collectionId));
  const envName = useStore((s) => (monitor.envId === undefined ? "active environment" : monitor.envId === null ? "no environment" : (s.envs.find((e) => e.id === monitor.envId)?.name ?? "missing environment")));
  const updateMonitor = useStore((s) => s.updateMonitor);
  const [showAll, setShowAll] = useState(false);
  const dot = !result ? "bg-slate-300 animate-pulse dark:bg-slate-600" : result.ok ? "bg-emerald-500" : "bg-rose-500";
  const failures = result?.failures ?? [];
  const tests = (result?.passed ?? 0) + (result?.failed ?? 0);
  return (
    <div className="group rounded-lg border border-slate-200 bg-white p-2 dark:border-white/[0.08] dark:bg-white/[0.02]">
      <div className="flex items-center gap-2">
        <span className={cx("h-2 w-2 shrink-0 rounded-full", dot)} />
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-slate-700 dark:text-slate-200" title={`${col?.name ?? "Deleted collection"} · ${envName} · ${intervalLabel(monitor.intervalSec)}`}>
          {col?.name ?? "Deleted collection"}
        </span>
        <IconButton onClick={() => updateMonitor(monitor.id, { notify: !monitor.notify })} title={monitor.notify ? "Notifications on — click to turn off" : "Notifications off — click to turn on"} aria-label="Toggle notifications" className={cx("opacity-0 group-hover:opacity-100", monitor.notify && "text-indigo-500")}>
          {monitor.notify ? <Bell size={12} /> : <BellOff size={12} />}
        </IconButton>
        <IconButton onClick={onCheck} title="Run now" aria-label="Run now" className="opacity-0 group-hover:opacity-100">
          <RefreshCw size={12} />
        </IconButton>
        <IconButton onClick={onRemove} title="Remove" aria-label="Remove monitor" className="opacity-0 group-hover:opacity-100">
          <Trash2 size={12} />
        </IconButton>
      </div>
      <div className="mt-0.5 text-[10px] text-slate-400">
        {intervalLabel(monitor.intervalSec)} · {envName}
      </div>
      <div className="mt-1 flex items-center gap-2 text-[11px]">
        {result ? (
          <>
            <span className={cx("font-semibold", result.ok ? "text-emerald-600 dark:text-emerald-400" : "text-rose-500")}>
              {result.error ? "Error" : result.ok ? "Passing" : `${failures.length} problem${failures.length === 1 ? "" : "s"}`}
            </span>
            {!result.error && (
              <span className="text-slate-500 dark:text-slate-400">
                {tests ? `${result.passed}/${tests} tests · ` : ""}
                {result.requests ?? 0} req · {formatMs(result.latencyMs)}
              </span>
            )}
            <div className="ml-auto flex items-center gap-2">
              <RunStrip runs={result.runs ?? []} />
              <span className="text-[10px] text-slate-400">{timeAgo(result.checkedAt)}</span>
            </div>
          </>
        ) : (
          <span className="text-slate-400">running…</span>
        )}
      </div>
      {(result?.error || failures.length > 0) && (
        <ul className="mt-1 space-y-0.5 text-[10px] text-rose-500">
          {result?.error && <li>{result.error}</li>}
          {(showAll ? failures : failures.slice(0, 3)).map((f, i) => (
            <li key={i} className="truncate" title={f}>
              {f}
            </li>
          ))}
          {failures.length > 3 && (
            <li>
              <button onClick={() => setShowAll((v) => !v)} className="text-slate-400 hover:underline">
                {showAll ? "Show less" : `Show all ${failures.length}`}
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

/** The last runs as small pass/fail bars, newest on the right. */
function RunStrip({ runs }: { runs: { at: number; ok: boolean }[] }) {
  return (
    <span className="flex h-3 items-end gap-px" aria-label={`${runs.filter((r) => r.ok).length} of ${runs.length} recent runs passed`}>
      {runs.slice(-16).map((r, i) => (
        <span key={i} title={`${r.ok ? "Passed" : "Failed"} · ${new Date(r.at).toLocaleTimeString()}`} className={cx("w-1 rounded-sm", r.ok ? "h-2 bg-emerald-500/70" : "h-3 bg-rose-500")} />
      ))}
    </span>
  );
}

function MonitorRow({
  monitor,
  result,
  onRemove,
  onCheck,
}: {
  monitor: Monitor;
  result?: MonitorResult;
  onRemove: () => void;
  onCheck: () => void;
}) {
  const dot = !result ? "bg-slate-300 dark:bg-slate-600" : result.ok ? "bg-emerald-500" : "bg-rose-500";

  return (
    <div className="group rounded-lg border border-slate-200 bg-white p-2 dark:border-white/[0.08] dark:bg-white/[0.02]">
      <div className="flex items-center gap-2">
        <span className={cx("h-2 w-2 shrink-0 rounded-full", dot)} />
        <span
          className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-700 dark:text-slate-200"
          title={monitor.url}
        >
          {monitor.url.replace(/^https?:\/\//, "")}
        </span>
        <span className="shrink-0 text-[10px] text-slate-400">{intervalLabel(monitor.intervalSec)}</span>
        <IconButton onClick={onCheck} title="Check now" className="opacity-0 group-hover:opacity-100">
          <RefreshCw size={12} />
        </IconButton>
        <IconButton onClick={onRemove} title="Remove" className="opacity-0 group-hover:opacity-100">
          <Trash2 size={12} />
        </IconButton>
      </div>

      <div className="mt-1.5 flex items-center gap-3 text-[11px]">
        {result ? (
          <>
            <span className={cx("font-mono font-semibold", result.ok ? statusColor(result.status ?? 0) : "text-rose-500")}>
              {result.error ? "DOWN" : (result.status ?? "—")}
            </span>
            {!result.error && (
              <span className="font-mono text-slate-500 dark:text-slate-400">
                {formatMs(result.latencyMs)}
              </span>
            )}
            {result.certExpiryDays != null && (
              <span className={cx("font-mono", certColor(result.certExpiryDays))} title="TLS certificate expiry">
                cert {result.certExpiryDays}d
              </span>
            )}
            <div className="ml-auto flex items-center gap-2">
              <Spark values={result.history} />
              <span className="text-[10px] text-slate-400">{timeAgo(result.checkedAt)}</span>
            </div>
          </>
        ) : (
          <span className="text-slate-400">checking…</span>
        )}
      </div>
      {result?.error && (
        <div className="mt-1 truncate text-[10px] text-rose-500" title={result.error}>
          {result.error}
        </div>
      )}
    </div>
  );
}
