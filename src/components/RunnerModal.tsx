import { useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  Copy,
  Terminal,
  ChevronDown,
  ChevronRight,
  CircleSlash,
  Download,
  FileSpreadsheet,
  GripVertical,
  Loader2,
  Play,
  Square,
  X,
  XCircle,
} from "lucide-react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useStore, type RunnerItem, type RunnerResult, type RunnerState } from "../store";
import type { Collection, CollectionItem } from "../lib/types";
import { readTextFile, writeFile } from "../lib/api";
import { collectionToPostman, environmentToPostman, fileStem, globalsToPostman } from "../lib/postmanExport";
import { redactCollection, redactEnvironment, redactVariables, scanCollection, scanEnvironment, scanVariables } from "../lib/secrets";
import { useSecretGuard } from "./SecretGuard";
import { parseDataFile } from "../lib/csv";
import { formatMs, methodColor, statusColor } from "../lib/format";
import { BodyPortal, Button, IconButton, Panel, Segmented, cx } from "./ui";

export function RunnerModal() {
  const runner = useStore((s) => s.runnerState);
  const close = useStore((s) => s.closeRunner);
  const open = !!runner;
  const running = !!runner?.running;
  // Escape closes the runner, like a click outside — but never stops a run.
  useEffect(() => {
    if (!open || running) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, running, close]);
  if (!runner) return null;
  return (
    <BodyPortal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-sm" onClick={runner.running ? undefined : close}>
        <Panel className="flex h-[min(42rem,90vh)] w-[56rem] max-w-[96vw] flex-col p-0 shadow-2xl">
          <div onClick={(e) => e.stopPropagation()} className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center gap-3 border-b border-slate-200 px-4 py-3 dark:border-white/[0.08]">
              <Play size={14} className="text-indigo-400" />
              <div className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-800 dark:text-slate-100">
                Runner · {runner.scopeLabel}
              </div>
              <button
                onClick={close}
                aria-label="Close runner"
                title={runner.running ? "Stop and close" : "Close"}
                className="no-drag rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-white/[0.06]"
              >
                <X size={16} />
              </button>
            </div>
            {runner.phase === "setup" ? <RunSetup runner={runner} /> : <RunResults runner={runner} />}
          </div>
        </Panel>
      </div>
    </BodyPortal>
  );
}

function RunSetup({ runner }: { runner: RunnerState }) {
  const setItems = useStore((s) => s.setRunnerItems);
  const setOptions = useStore((s) => s.setRunnerOptions);
  const startRun = useStore((s) => s.startRun);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);
  const [cli, setCli] = useState(false);
  const envName = useStore((s) => s.envs.find((e) => e.id === s.activeEnvId)?.name ?? "");
  const { items, options } = runner;
  const selected = items.filter((i) => i.selected).length;

  const move = (from: number, to: number) => {
    if (to < 0 || to >= items.length || from === to) return;
    const next = items.slice();
    const [it] = next.splice(from, 1);
    next.splice(to, 0, it);
    setItems(next);
  };
  const toggle = (id: string, on: boolean) => setItems(items.map((i) => (i.id === id ? { ...i, selected: on } : i)));

  const chooseData = async () => {
    setDataError(null);
    const picked = await openDialog({ multiple: false, filters: [{ name: "Data file (CSV or JSON)", extensions: ["csv", "json", "txt"] }] });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (!path) return;
    try {
      const name = path.split(/[\\/]/).pop() ?? path;
      const rows = parseDataFile(name, await readTextFile(path));
      if (!rows.length) throw new Error("The file has no data rows.");
      setOptions({ data: rows, dataFileName: name, iterations: rows.length });
    } catch (e) {
      setDataError(e instanceof Error ? e.message : String(e));
    }
  };
  const columns = options.data?.length ? Object.keys(options.data[0]) : [];

  return (
    <>
      <div className="grid min-h-0 flex-1 gap-4 p-4 md:grid-cols-[1fr_18rem]">
        <section className="flex min-h-0 flex-col">
          <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-500">
            <span>
              Requests to run — <b>{selected}</b> of {items.length} · drag to reorder
            </span>
            <span className="flex gap-2">
              <button className="hover:text-indigo-500" onClick={() => setItems(items.map((i) => ({ ...i, selected: true })))}>
                Select all
              </button>
              <button className="hover:text-indigo-500" onClick={() => setItems(items.map((i) => ({ ...i, selected: false })))}>
                None
              </button>
            </span>
          </div>
          <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-slate-200 dark:border-white/[0.07]">
            {items.length === 0 && <div className="p-6 text-center text-xs text-slate-400">There are no requests here to run.</div>}
            {items.map((it: RunnerItem, idx) => (
              <div
                key={it.id}
                draggable
                onDragStart={(e) => {
                  setDragFrom(idx);
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragFrom !== null) move(dragFrom, idx);
                  setDragFrom(null);
                }}
                onDragEnd={() => setDragFrom(null)}
                className={cx(
                  "group flex items-center gap-2 border-b border-slate-100 px-2 py-1.5 text-xs last:border-0 dark:border-white/[0.05]",
                  dragFrom === idx && "opacity-40",
                )}
              >
                <GripVertical size={12} className="shrink-0 cursor-grab text-slate-300 dark:text-slate-600" aria-hidden />
                <input
                  type="checkbox"
                  checked={it.selected}
                  onChange={(e) => toggle(it.id, e.target.checked)}
                  aria-label={`Run ${it.name}`}
                  className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-indigo-500"
                />
                <span className={cx("w-12 shrink-0 font-mono text-[10px] font-bold", methodColor(it.method))}>{it.method}</span>
                <span className={cx("min-w-0 flex-1 truncate", it.selected ? "text-slate-700 dark:text-slate-200" : "text-slate-400")}>
                  {it.name}
                  {it.path && <span className="ml-1.5 text-[10px] text-slate-400">{it.path}</span>}
                </span>
                <span className="flex shrink-0 opacity-0 transition group-hover:opacity-100">
                  <IconButton onClick={() => move(idx, idx - 1)} aria-label={`Move ${it.name} up`} disabled={idx === 0} className="h-6 w-6">
                    <ArrowUp size={12} />
                  </IconButton>
                  <IconButton onClick={() => move(idx, idx + 1)} aria-label={`Move ${it.name} down`} disabled={idx === items.length - 1} className="h-6 w-6">
                    <ArrowDown size={12} />
                  </IconButton>
                </span>
              </div>
            ))}
          </div>
          {!!runner.excluded?.length && (
            <div className="mt-1.5 text-[11px] text-slate-500" title={runner.excluded.map((e) => `${e.tag} ${e.name}`).join("\n")}>
              Not in this run: {runner.excluded.length} {runner.excluded.length === 1 ? "request that isn't" : "requests that aren't"} HTTP (
              {[...new Set(runner.excluded.map((e) => e.tag))].join(", ")}) — run {runner.excluded.length === 1 ? "it" : "them"} from {runner.excluded.length === 1 ? "its" : "their"} own tab.
            </div>
          )}
        </section>

        <section className="space-y-4 overflow-auto text-xs text-slate-600 dark:text-slate-300">
          <label className="block">
            <span className="mb-1 block font-medium">Iterations</span>
            <input
              type="number"
              min={1}
              max={10000}
              value={options.iterations}
              onChange={(e) => setOptions({ iterations: Math.max(1, Math.min(10000, Math.round(Number(e.target.value) || 1))) })}
              className="w-24 rounded-md border border-slate-200 bg-white px-2 py-1 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03]"
            />
          </label>
          <label className="block">
            <span className="mb-1 block font-medium">Delay between requests</span>
            <span className="flex items-center gap-1.5">
              <input
                type="number"
                min={0}
                max={600000}
                step={100}
                value={options.delayMs}
                onChange={(e) => setOptions({ delayMs: Math.max(0, Math.min(600000, Math.round(Number(e.target.value) || 0))) })}
                className="w-24 rounded-md border border-slate-200 bg-white px-2 py-1 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03]"
              />
              ms
            </span>
          </label>
          <div>
            <span className="mb-1 block font-medium">Data file</span>
            {options.data ? (
              <div className="space-y-1 rounded-md border border-slate-200 p-2 dark:border-white/[0.08]">
                <div className="flex items-center gap-1.5">
                  <FileSpreadsheet size={13} className="shrink-0 text-emerald-500" />
                  <span className="min-w-0 flex-1 truncate font-medium">{options.dataFileName}</span>
                  <button onClick={() => setOptions({ data: null, dataFileName: undefined })} className="text-slate-400 hover:text-rose-500" aria-label="Remove data file">
                    <X size={12} />
                  </button>
                </div>
                <div className="text-[11px] text-slate-400">
                  {options.data.length} row{options.data.length === 1 ? "" : "s"} · use as{" "}
                  {columns.slice(0, 6).map((c) => (
                    <code key={c} className="mr-1 rounded bg-slate-100 px-1 dark:bg-white/[0.06]">{`{{${c}}}`}</code>
                  ))}
                  {columns.length > 6 && "…"}
                </div>
              </div>
            ) : (
              <Button variant="subtle" onClick={chooseData} className="px-2 py-1 text-xs">
                Choose CSV or JSON…
              </Button>
            )}
            {dataError && <div className="mt-1 text-[11px] text-rose-500">{dataError}</div>}
            <p className="mt-1 text-[11px] leading-snug text-slate-400">
              Each row is one iteration: its columns become variables and <code>pm.iterationData</code>.
            </p>
          </div>
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={options.stopOnFailure}
              onChange={(e) => setOptions({ stopOnFailure: e.target.checked })}
              className="mt-0.5 h-3.5 w-3.5 cursor-pointer accent-indigo-500"
            />
            <span>
              Stop on the first failure
              <span className="block text-[11px] text-slate-400">An error, a 4xx/5xx status or a failing test.</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={options.keepVariables}
              onChange={(e) => setOptions({ keepVariables: e.target.checked })}
              className="mt-0.5 h-3.5 w-3.5 cursor-pointer accent-indigo-500"
            />
            <span>
              Keep variable values
              <span className="block text-[11px] text-slate-400">
                Save what scripts set in the environment, collection and globals when the run ends.
              </span>
            </span>
          </label>
        </section>
      </div>
      {cli && <NewmanPanel runner={runner} onClose={() => setCli(false)} />}
      <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 dark:border-white/[0.08]">
        <span className="text-[11px] text-slate-400">
          {selected} request{selected === 1 ? "" : "s"} × {options.iterations} iteration{options.iterations === 1 ? "" : "s"}
          {options.delayMs > 0 && ` · ${options.delayMs} ms apart`}
          {" · "}
          {envName ? (
            <>
              environment <b className="font-medium text-slate-500 dark:text-slate-300">{envName}</b>
            </>
          ) : (
            "no environment"
          )}
          {" · "}
          <button onClick={() => setCli((v) => !v)} aria-expanded={cli} className="inline-flex items-center gap-1 text-indigo-500 hover:underline">
            <Terminal size={11} /> Run in CI…
          </button>
        </span>
        <Button variant="primary" onClick={() => void startRun()} disabled={selected === 0}>
          <Play size={13} /> Run {runner.scopeLabel.length > 28 ? "" : runner.scopeLabel}
        </Button>
      </div>
    </>
  );
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Run the collection with newman (Postman's command-line runner): export the
 *  collection, environment and globals as Postman files, then copy the command. */
function NewmanPanel({ runner, onClose }: { runner: RunnerState; onClose: () => void }) {
  const col = useStore((s) => s.collections.find((c) => c.id === runner.collectionId));
  const env = useStore((s) => s.envs.find((e) => e.id === s.activeEnvId));
  const globals = useStore((s) => s.globals);
  const { guard, element } = useSecretGuard();
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  if (!col) return null;
  // newman sends HTTP only: leave gRPC, WebSocket… requests out of its copy.
  const keepHttp = (items: CollectionItem[]): CollectionItem[] =>
    items
      .filter((it) => it.kind !== "request" || !it.request?.mode || it.request.mode === "http")
      .map((it) => (it.children?.length ? { ...it, children: keepHttp(it.children) } : it));
  const runnable: Collection = { ...col, items: keepHttp(col.items) };
  const o = runner.options;
  const colFile = `${fileStem(col.name)}.postman_collection.json`;
  const envFile = env ? `${fileStem(env.name || "Environment")}.postman_environment.json` : "";
  const hasGlobals = globals.some((g) => g.key);
  const folder = runner.folderId ? runner.scopeLabel.split(" · ").slice(1).join(" · ") : "";
  const parts = ["npx newman run", shq(colFile)];
  if (envFile) parts.push("-e", shq(envFile));
  if (hasGlobals) parts.push("-g", shq("globals.postman_globals.json"));
  if (folder) parts.push("--folder", shq(folder));
  if (o.data && o.dataFileName) parts.push("-d", shq(o.dataFileName));
  else if (o.iterations > 1) parts.push("-n", String(o.iterations));
  if (o.delayMs > 0) parts.push("--delay-request", String(o.delayMs));
  if (o.stopOnFailure) parts.push("--bail");
  const json = JSON.stringify(runnable);
  const vaultRefs = [...new Set([...json.matchAll(/\{\{\s*vault:([\w.-]+)\s*\}\}/g)].map((m) => m[1]))];
  for (const v of vaultRefs) parts.push("--env-var", shq(`vault:${v}=…`));
  const command = parts.join(" ");
  const skipped = runner.items.filter((i) => !i.selected).length;

  const exportFiles = async () => {
    setNote(null);
    const picked = await openDialog({ directory: true, multiple: false, title: "Choose a folder for the newman files" });
    const dir = Array.isArray(picked) ? picked[0] : picked;
    if (!dir) return;
    const findings = [...scanCollection(runnable), ...(env ? scanEnvironment(env) : []), ...(hasGlobals ? scanVariables(globals, "Globals") : [])];
    guard({
      what: `“${col.name}”${env ? ` and “${env.name}”` : ""}`,
      findings,
      exportWith: async (redact) => {
        try {
          const sep = dir.includes("\\") ? "\\" : "/";
          await writeFile(`${dir}${sep}${colFile}`, collectionToPostman(redact ? redactCollection(runnable) : runnable));
          if (env) await writeFile(`${dir}${sep}${envFile}`, environmentToPostman(redact ? redactEnvironment(env) : env));
          if (hasGlobals) await writeFile(`${dir}${sep}globals.postman_globals.json`, globalsToPostman(redact ? redactVariables(globals) : globals));
          const n = 1 + (env ? 1 : 0) + (hasGlobals ? 1 : 0);
          setNote({ text: `Saved ${n} file${n === 1 ? "" : "s"} to ${dir.split(/[\\/]/).pop()}.${redact && findings.length ? " Secrets were left out — pass them with --env-var." : ""}`, ok: true });
        } catch (e) {
          setNote({ text: `Export failed: ${e instanceof Error ? e.message : String(e)}`, ok: false });
        }
      },
    });
  };

  return (
    <div className="space-y-2 border-t border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600 dark:border-white/[0.08] dark:bg-white/[0.02] dark:text-slate-300">
      <div className="flex items-center gap-2">
        <Terminal size={13} className="text-indigo-400" />
        <span className="font-medium">Run from a terminal or CI with newman</span>
        <button onClick={onClose} aria-label="Close" className="ml-auto rounded p-0.5 text-slate-400 hover:text-slate-600">
          <X size={13} />
        </button>
      </div>
      <p className="text-[11px] text-slate-500">
        newman is Postman's command-line runner (Node.js). Export the files into your project, then run this command from that folder:
      </p>
      <div className="flex items-start gap-2">
        <code className="min-w-0 flex-1 break-all rounded-md bg-white px-2 py-1.5 font-mono text-[11px] text-slate-700 dark:bg-black/30 dark:text-slate-200">{command}</code>
        <button
          onClick={async () => {
            await navigator.clipboard.writeText(command).catch(() => {});
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }}
          aria-label="Copy the command"
          title="Copy"
          className="rounded-md p-1.5 text-slate-500 hover:bg-white dark:hover:bg-white/[0.06]"
        >
          {copied ? <Check size={13} className="text-emerald-500" /> : <Copy size={13} />}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="subtle" onClick={() => void exportFiles()} className="px-3 py-1 text-xs">
          Export files…
        </Button>
        {note && <span className={note.ok ? "text-emerald-600 dark:text-emerald-400" : "text-rose-500"}>{note.text}</span>}
      </div>
      <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-slate-500">
        {o.data && <li>Put {o.dataFileName} next to the exported files (newman reads it with -d).</li>}
        {vaultRefs.length > 0 && <li>Vault secrets stay on this Mac: replace each “…” with the value, or set it from your CI's secret store.</li>}
        {skipped > 0 && <li>newman runs every request{folder ? " in the folder" : ""}; the {skipped} you unticked here will run too.</li>}
        {!!runner.excluded?.length && <li>Requests that aren't HTTP (gRPC, WebSocket…) are left out of these files.</li>}
      </ul>
      {element}
    </div>
  );
}

type Filter = "all" | "passed" | "failed";

function RunResults({ runner }: { runner: RunnerState }) {
  const stopRun = useStore((s) => s.stopRun);
  const startRun = useStore((s) => s.startRun);
  const runCollection = useStore((s) => s.runCollection);
  const [filter, setFilter] = useState<Filter>("all");
  const [openId, setOpenId] = useState<string | null>(null);
  const [exported, setExported] = useState<string | null>(null);
  const { results } = runner;

  const stats = useMemo(() => {
    const passed = results.filter((r) => r.ok).length;
    const testsPassed = results.reduce((a, r) => a + r.testsPassed, 0);
    const testsFailed = results.reduce((a, r) => a + r.testsFailed, 0);
    const time = results.reduce((a, r) => a + r.timeMs, 0);
    return { passed, failed: results.length - passed, testsPassed, testsFailed, avg: results.length ? time / results.length : 0 };
  }, [results]);
  const shown = results.filter((r) => (filter === "all" ? true : filter === "passed" ? r.ok : !r.ok));
  const multiIter = runner.options.iterations > 1;
  const elapsed = (runner.finishedAt ?? Date.now()) - (runner.startedAt ?? Date.now());

  const exportResults = async () => {
    const path = await saveDialog({
      defaultPath: `${runner.scopeLabel.replace(/[\\/:*?"<>|]+/g, "-")} run.json`,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!path) return;
    const doc = {
      run: runner.scopeLabel,
      startedAt: runner.startedAt ? new Date(runner.startedAt).toISOString() : null,
      finishedAt: runner.finishedAt ? new Date(runner.finishedAt).toISOString() : null,
      stopped: !!runner.stopped,
      iterations: runner.options.iterations,
      dataFile: runner.options.dataFileName ?? null,
      totals: {
        requests: results.length,
        passed: stats.passed,
        failed: stats.failed,
        testsPassed: stats.testsPassed,
        testsFailed: stats.testsFailed,
        averageResponseTimeMs: Math.round(stats.avg),
      },
      results: results.map((r) => ({
        iteration: r.iteration + 1,
        name: r.name,
        method: r.method,
        url: r.url,
        status: r.status ?? null,
        ok: r.ok,
        timeMs: Math.round(r.timeMs),
        error: r.error ?? null,
        tests: (r.tests ?? []).map((t) => ({ name: t.name, passed: t.passed, skipped: !!t.skipped, error: t.error ?? null })),
      })),
    };
    await writeFile(path, JSON.stringify(doc, null, 2));
    setExported(path.split(/[\\/]/).pop() ?? path);
    setTimeout(() => setExported(null), 3000);
  };

  return (
    <>
      <div className="space-y-2 border-b border-slate-200 px-4 py-3 dark:border-white/[0.08]">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          {runner.running ? (
            <span className="flex items-center gap-1.5 text-indigo-500">
              <Loader2 size={12} className="animate-spin" />
              {runner.done}/{runner.total}
              {multiIter && ` · iteration ${runner.iteration + 1} of ${runner.options.iterations}`}
            </span>
          ) : (
            <span className="text-slate-500">
              {runner.stopped ? "Stopped" : "Finished"} · {results.length} request{results.length === 1 ? "" : "s"} in {formatMs(elapsed)}
            </span>
          )}
          <span className="text-emerald-500">{stats.passed} passed</span>
          {stats.failed > 0 && <span className="text-rose-500">{stats.failed} failed</span>}
          {(stats.testsPassed > 0 || stats.testsFailed > 0) && (
            <span className="text-slate-500">
              tests <span className="text-emerald-500">{stats.testsPassed}✓</span>
              {stats.testsFailed > 0 && <span className="ml-1 text-rose-500">{stats.testsFailed}✗</span>}
            </span>
          )}
          {results.length > 0 && <span className="text-slate-400">avg {formatMs(stats.avg)}</span>}
          <span className="ml-auto flex items-center gap-1.5">
            {runner.running ? (
              <Button variant="subtle" onClick={stopRun} className="px-2 py-1 text-xs">
                <Square size={11} /> Stop
              </Button>
            ) : (
              <>
                {exported && <span className="text-[11px] text-emerald-500">Saved {exported}</span>}
                <IconButton onClick={exportResults} title="Export results (JSON)" aria-label="Export results">
                  <Download size={14} />
                </IconButton>
                <Button variant="subtle" onClick={() => void runCollection(runner.collectionId, runner.folderId).then(() => restoreSetup(runner))} className="px-2 py-1 text-xs">
                  Edit run
                </Button>
                <Button variant="primary" onClick={() => void startRun()} className="px-2 py-1 text-xs">
                  <Play size={11} /> Run again
                </Button>
              </>
            )}
          </span>
        </div>
        <div className="h-1 w-full overflow-hidden rounded bg-slate-100 dark:bg-white/[0.06]">
          <div
            className={cx("h-full transition-all", stats.failed > 0 ? "bg-rose-500" : "bg-emerald-500")}
            style={{ width: `${runner.total ? Math.min(100, (runner.done / runner.total) * 100) : 0}%` }}
          />
        </div>
        <Segmented
          options={[
            { value: "all", label: "All", badge: results.length || undefined },
            { value: "passed", label: "Passed", badge: stats.passed || undefined },
            { value: "failed", label: "Failed", badge: stats.failed || undefined },
          ]}
          value={filter}
          onChange={setFilter}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {shown.length === 0 && !runner.running && (
          <div className="p-6 text-center text-xs text-slate-400">{results.length ? "Nothing matches this filter." : "Nothing ran."}</div>
        )}
        {shown.map((r, idx) => {
          const prev = shown[idx - 1];
          return (
            <div key={r.id}>
              {multiIter && (!prev || prev.iteration !== r.iteration) && (
                <div className="sticky top-0 z-10 bg-slate-50 px-4 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:bg-[#10141c]">
                  Iteration {r.iteration + 1}
                </div>
              )}
              <ResultRow r={r} open={openId === r.id} onToggle={() => setOpenId(openId === r.id ? null : r.id)} />
            </div>
          );
        })}
      </div>
    </>
  );
}

/** "Edit run" reopens setup; keep the order/selection the run used. */
function restoreSetup(prev: RunnerState) {
  const st = useStore.getState().runnerState;
  if (!st || st.phase !== "setup") return;
  const byId = new Map(st.items.map((i) => [i.id, i]));
  const kept = prev.items.filter((i) => byId.has(i.id));
  const added = st.items.filter((i) => !prev.items.some((p) => p.id === i.id));
  useStore.setState({ runnerState: { ...st, items: [...kept, ...added], options: prev.options } });
}

function ResultRow({ r, open, onToggle }: { r: RunnerResult; open: boolean; onToggle: () => void }) {
  return (
    <div className="border-b border-slate-100 text-xs last:border-0 dark:border-white/[0.05]">
      <button onClick={onToggle} className="flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-slate-50 dark:hover:bg-white/[0.03]">
        {open ? <ChevronDown size={12} className="shrink-0 text-slate-400" /> : <ChevronRight size={12} className="shrink-0 text-slate-400" />}
        {r.ok ? <CheckCircle2 size={15} className="shrink-0 text-emerald-500" /> : <XCircle size={15} className="shrink-0 text-rose-500" />}
        <span className={cx("w-14 shrink-0 font-mono text-[10px] font-bold", methodColor(r.method))}>{r.method}</span>
        <span className="min-w-0 flex-1 truncate text-slate-700 dark:text-slate-200" title={r.name}>
          {r.name}
        </span>
        {r.error ? (
          <span className="max-w-[16rem] truncate text-rose-500" title={r.error}>
            {r.error}
          </span>
        ) : (
          (r.testsPassed > 0 || r.testsFailed > 0) && (
            <span className="font-mono text-[10px]">
              <span className="text-emerald-500">{r.testsPassed}✓</span>
              {r.testsFailed > 0 && <span className="ml-1 text-rose-500">{r.testsFailed}✗</span>}
            </span>
          )
        )}
        <span className={cx("w-10 shrink-0 text-right font-mono font-semibold", statusColor(r.status ?? 0))}>{r.status ?? "—"}</span>
        <span className="w-16 shrink-0 text-right font-mono text-slate-400">{formatMs(r.timeMs)}</span>
      </button>
      {open && (
        <div className="space-y-1.5 bg-slate-50/60 px-11 pb-3 pt-1 dark:bg-white/[0.02]">
          {r.url && <div className="truncate font-mono text-[11px] text-slate-500">{r.url}</div>}
          {r.error && <div className="text-[11px] text-rose-500">{r.error}</div>}
          {(r.tests ?? []).length === 0 ? (
            <div className="text-[11px] text-slate-400">No tests ran for this request.</div>
          ) : (
            (r.tests ?? []).map((t, i) => (
              <div key={i} className="flex gap-2">
                {t.skipped ? (
                  <CircleSlash size={13} className="mt-0.5 shrink-0 text-slate-400" />
                ) : t.passed ? (
                  <CheckCircle2 size={13} className="mt-0.5 shrink-0 text-emerald-500" />
                ) : (
                  <XCircle size={13} className="mt-0.5 shrink-0 text-rose-500" />
                )}
                <div className="min-w-0">
                  <div className={t.passed ? "text-slate-600 dark:text-slate-300" : "text-rose-500"}>{t.name}</div>
                  {!t.passed && t.error && <div className="break-words font-mono text-[11px] text-slate-400">{t.error}</div>}
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
