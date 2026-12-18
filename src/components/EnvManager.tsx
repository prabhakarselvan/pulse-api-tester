import { useEffect, useRef, useState } from "react";
import { Check, Download, Eye, EyeOff, Globe, Layers, Plus, Trash2, Upload, KeyRound } from "lucide-react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useStore } from "../store";
import * as api from "../lib/api";
import type { KeyValue, SavedEnvironment } from "../lib/types";
import { environmentToPostman, fileStem, globalsToPostman } from "../lib/postmanExport";
import { redactEnvironment, redactVariables, scanEnvironment, scanVariables } from "../lib/secrets";
import { useSecretGuard } from "./SecretGuard";
import { UndoDeleteBar } from "./Trash";
import { VaultEditor } from "./Vault";
import {
  AnchoredPanel,
  BodyPortal,
  Button,
  cx,
  EmptyState,
  IconButton,
  KeyValueEditor,
  Panel,
  TextInput,
} from "./ui";

/** Close a popover on Escape while it is open. */
function useEscape(active: boolean, close: () => void) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      // An inline editor inside handles its own Escape first.
      if (e.key === "Escape" && !(e.target instanceof HTMLInputElement)) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, close]);
}

const blankEnv = (): SavedEnvironment => ({
  id: "",
  name: "New environment",
  variables: [],
  createdAt: 0,
  updatedAt: 0,
});

/** Title-bar control: pick the active environment or open the manager. */
export function EnvControl() {
  const envs = useStore((s) => s.envs);
  const activeEnvId = useStore((s) => s.activeEnvId);
  const setActiveEnvId = useStore((s) => s.setActiveEnvId);
  const [menuOpen, setMenuOpen] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  useEscape(menuOpen, () => setMenuOpen(false));

  const active = envs.find((e) => e.id === activeEnvId);
  const anchorRef = useRef<HTMLButtonElement>(null);

  return (
    <div className="relative no-drag">
      <button
        ref={anchorRef}
        onClick={() => setMenuOpen((o) => !o)}
        className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 transition hover:bg-slate-50 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-300 dark:hover:bg-white/[0.07]"
        title="Environment"
      >
        <Layers size={13} className={active ? "text-indigo-400" : "text-slate-400"} />
        {active ? active.name : "No environment"}
      </button>
      {menuOpen && (
        <AnchoredPanel anchor={anchorRef.current} onClose={() => setMenuOpen(false)}>
          <div className="w-56 rounded-lg border border-slate-200 bg-white p-1 shadow-xl dark:border-white/10 dark:bg-[#141925]">
            <MenuItem
              active={!activeEnvId}
              label="No environment"
              onClick={() => {
                setActiveEnvId(null);
                setMenuOpen(false);
              }}
            />
            {envs.map((e) => (
              <MenuItem
                key={e.id}
                active={e.id === activeEnvId}
                label={e.name}
                onClick={() => {
                  setActiveEnvId(e.id);
                  setMenuOpen(false);
                }}
              />
            ))}
            <div className="my-1 border-t border-slate-100 dark:border-white/[0.06]" />
            <button
              onClick={() => {
                setManagerOpen(true);
                setMenuOpen(false);
              }}
              className="w-full rounded-md px-3 py-1.5 text-left text-xs text-indigo-500 transition hover:bg-slate-100 dark:hover:bg-white/[0.06]"
            >
              Environments & globals…
            </button>
          </div>
        </AnchoredPanel>
      )}
      {managerOpen && <EnvManagerModal onClose={() => setManagerOpen(false)} />}
    </div>
  );
}

function MenuItem({
  active,
  label,
  onClick,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="flex w-full items-center justify-between rounded-md px-3 py-1.5 text-left text-xs text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-white/[0.06]"
    >
      {label}
      {active && <Check size={13} className="text-indigo-500" />}
    </button>
  );
}

export function EnvManagerModal({ onClose }: { onClose: () => void }) {
  const envs = useStore((s) => s.envs);
  const removeEnv = useStore((s) => s.removeEnv);
  const refreshEnvs = useStore((s) => s.refreshEnvs);
  const globals = useStore((s) => s.globals);
  const setGlobals = useStore((s) => s.setGlobals);
  const [editing, setEditing] = useState<SavedEnvironment | null>(envs[0] ?? null);
  // Non-null while the Globals entry is selected.
  const [globalsDraft, setGlobalsDraft] = useState<KeyValue[] | null>(envs.length ? null : structuredClone(globals));
  const [vaultOpen, setVaultOpen] = useState(false);
  const vaultNames = useStore((s) => s.vaultNames);
  const [savedNote, setSavedNote] = useState(false);

  const flashSaved = () => {
    setSavedNote(true);
    setTimeout(() => setSavedNote(false), 1400);
  };

  const save = async () => {
    if (!editing) return;
    const saved = await api.saveEnv(editing);
    await refreshEnvs();
    setEditing(saved);
    flashSaved();
  };

  const saveGlobals = async () => {
    if (!globalsDraft) return;
    await setGlobals(globalsDraft.filter((v) => v.key || v.value));
    flashSaved();
  };

  const importPostman = useStore((s) => s.importPostman);
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null);
  const flash = (text: string, ok = true) => {
    setNote({ text, ok });
    setTimeout(() => setNote(null), 4000);
  };
  const doImport = async () => {
    const picked = await openDialog({
      multiple: true,
      filters: [{ name: "Postman environment or globals", extensions: ["json"] }],
    });
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (!paths.length) return;
    try {
      const texts = await Promise.all(paths.map((p) => api.readTextFile(p)));
      const r = await importPostman(texts);
      const parts = [
        r.environments ? `${r.environments} environment(s)` : "",
        r.globals ? `${r.globals} global variable(s)` : "",
        r.collections ? `${r.collections} collection(s)` : "",
      ].filter(Boolean);
      flash(`Imported ${parts.join(", ")}.`);
      if (r.globals && !r.environments) setGlobalsDraft(structuredClone(useStore.getState().globals));
    } catch (e) {
      flash(e instanceof Error ? e.message : String(e), false);
    }
  };
  const { guard, element: guardElement } = useSecretGuard();
  const writeExport = async (name: string, json: string, suffix: string, note: string) => {
    const path = await saveDialog({
      defaultPath: `${fileStem(name)}.${suffix}.json`,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!path) return;
    try {
      await api.writeFile(path, json);
      flash(`Exported to ${path.split(/[\\/]/).pop()}.${note ? ` ${note}` : ""}`);
    } catch (e) {
      flash(`Export failed: ${e instanceof Error ? e.message : String(e)}`, false);
    }
  };
  const secretNote = (redact: boolean, n: number) => (!n ? "" : redact ? `${n} secret${n === 1 ? " was" : "s were"} left out.` : `It includes ${n} secret${n === 1 ? "" : "s"}.`);
  const exportEnv = (env: SavedEnvironment) => {
    const findings = scanEnvironment(env);
    guard({
      what: `“${env.name || "Environment"}”`,
      findings,
      exportWith: (redact) => writeExport(env.name, environmentToPostman(redact ? redactEnvironment(env) : env), "postman_environment", secretNote(redact, findings.length)),
    });
  };
  const exportGlobals = (vars: KeyValue[]) => {
    const findings = scanVariables(vars, "Globals");
    guard({
      what: "Globals",
      findings,
      exportWith: (redact) => writeExport("Globals", globalsToPostman(redact ? redactVariables(vars) : vars), "postman_globals", secretNote(redact, findings.length)),
    });
  };

  // Two-step delete: the first click arms it for 3 seconds.
  const [armDel, setArmDel] = useState(false);
  const del = async () => {
    if (!editing?.id) {
      setEditing(null);
      return;
    }
    if (!armDel) {
      setArmDel(true);
      setTimeout(() => setArmDel(false), 3000);
      return;
    }
    setArmDel(false);
    await removeEnv(editing.id);
    setEditing(null);
  };

  return (
    <BodyPortal>
    {guardElement}
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm"
      onClick={onClose}
    >
      <Panel className="flex h-[28rem] w-[44rem] max-w-[92vw] overflow-hidden p-0 shadow-2xl">
        <div onClick={(e) => e.stopPropagation()} className="flex w-full">
          {/* list */}
          <aside className="flex w-48 shrink-0 flex-col border-r border-slate-200 dark:border-white/[0.08]">
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Environments
              </span>
              <div className="flex items-center">
                <IconButton onClick={doImport} title="Import a Postman environment or globals file">
                  <Upload size={14} />
                </IconButton>
                <IconButton
                  onClick={() => {
                    setVaultOpen(false);
                    setGlobalsDraft(null);
                    setEditing(blankEnv());
                  }}
                  title="New environment"
                >
                  <Plus size={15} />
                </IconButton>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              <button
                onClick={() => {
                  setVaultOpen(true);
                  setEditing(null);
                  setGlobalsDraft(null);
                }}
                className={cx(
                  "flex w-full items-center gap-1.5 border-b border-slate-100 px-3 py-2 text-left text-xs transition dark:border-white/[0.05]",
                  vaultOpen ? "bg-indigo-500/10 text-indigo-500" : "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-white/[0.04]",
                )}
              >
                <KeyRound size={12} className="shrink-0" /> Vault
                <span className="ml-auto text-[10px] text-slate-400">{vaultNames.length || ""}</span>
              </button>
              <button
                onClick={() => {
                  setVaultOpen(false);
                  setEditing(null);
                  setGlobalsDraft(structuredClone(globals));
                }}
                className={cx(
                  "flex w-full items-center gap-1.5 border-b border-slate-100 px-3 py-2 text-left text-xs transition dark:border-white/[0.05]",
                  globalsDraft
                    ? "bg-indigo-500/10 text-indigo-500"
                    : "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-white/[0.04]",
                )}
              >
                <Globe size={12} className="shrink-0" /> Globals
                <span className="ml-auto text-[10px] text-slate-400">{globals.filter((v) => v.key).length || ""}</span>
              </button>
              {envs.map((e) => (
                <button
                  key={e.id}
                  onClick={() => {
                    setVaultOpen(false);
                    setGlobalsDraft(null);
                    setEditing(structuredClone(e));
                  }}
                  className={cx(
                    "block w-full truncate px-3 py-2 text-left text-xs transition",
                    !globalsDraft && !vaultOpen && editing?.id === e.id
                      ? "bg-indigo-500/10 text-indigo-500"
                      : "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-white/[0.04]",
                  )}
                >
                  {e.name}
                </button>
              ))}
              {envs.length === 0 && (
                <div className="px-3 py-4 text-[11px] text-slate-400">No environments yet.</div>
              )}
            </div>
            {note && (
              <div
                role="status"
                className={cx(
                  "border-t border-slate-100 px-3 py-2 text-[11px] leading-snug dark:border-white/[0.06]",
                  note.ok ? "text-emerald-600 dark:text-emerald-400" : "text-rose-500",
                )}
              >
                {note.text}
              </div>
            )}
            <UndoDeleteBar />
          </aside>

          {/* editor */}
          <main className="flex min-w-0 flex-1 flex-col p-4">
            {vaultOpen ? (
              <VaultEditor />
            ) : globalsDraft ? (
              <div className="flex min-h-0 flex-1 flex-col gap-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">Globals</span>
                  <IconButton
                    onClick={() => exportGlobals(globalsDraft)}
                    title="Export as a Postman globals file"
                  >
                    <Download size={14} />
                  </IconButton>
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  Available to every request whatever environment is selected. A collection or environment value with the
                  same name wins. Scripts use <code className="rounded bg-slate-100 px-1 dark:bg-white/[0.06]">pm.globals</code>.
                </div>
                <div className="min-h-0 flex-1 overflow-auto">
                  <KeyValueEditor
                    items={globalsDraft}
                    onChange={setGlobalsDraft}
                    keyPlaceholder="name"
                    valuePlaceholder="value"
                    bulkEdit
                    secrets
                  />
                </div>
                <div className="flex items-center justify-end gap-2">
                  {savedNote && <span className="text-xs text-emerald-500">Saved</span>}
                  <Button variant="ghost" onClick={onClose}>
                    Close
                  </Button>
                  <Button variant="primary" onClick={saveGlobals}>
                    Save
                  </Button>
                </div>
              </div>
            ) : editing ? (
              <div className="flex min-h-0 flex-1 flex-col gap-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                    {editing.id ? "Edit environment" : "New environment"}
                  </span>
                  <div className="flex items-center">
                    <IconButton
                      onClick={() => exportEnv(editing)}
                      title="Export as a Postman environment file"
                    >
                      <Download size={14} />
                    </IconButton>
                    <IconButton
                      onClick={del}
                      title={armDel ? "Click again to delete this environment" : "Delete environment"}
                      className={armDel ? "bg-rose-500/10" : undefined}
                    >
                      <Trash2 size={14} className={armDel ? "text-rose-500" : undefined} />
                    </IconButton>
                  </div>
                </div>
                <TextInput
                  value={editing.name}
                  placeholder="Environment name"
                  onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                />
                <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  Variables — reference as{" "}
                  <code className="rounded bg-slate-100 px-1 dark:bg-white/[0.06]">{"{{key}}"}</code>{" "}
                  in URL, headers, body or auth.
                </div>
                <div className="min-h-0 flex-1 overflow-auto">
                  <KeyValueEditor
                    items={editing.variables}
                    onChange={(variables) => setEditing({ ...editing, variables })}
                    keyPlaceholder="base_url"
                    valuePlaceholder="https://api.example.com"
                    bulkEdit
                    secrets
                  />
                </div>
                <div className="flex items-center justify-end gap-2">
                  {savedNote && <span className="text-xs text-emerald-500">Saved</span>}
                  <Button variant="ghost" onClick={onClose}>
                    Close
                  </Button>
                  <Button variant="primary" onClick={save}>
                    Save
                  </Button>
                </div>
              </div>
            ) : (
              <EmptyState
                icon={<Layers size={32} strokeWidth={1.3} />}
                title="No environment selected"
                subtitle="Create one, or pick an environment from the left."
              >
                <Button variant="primary" onClick={() => setEditing(blankEnv())}>
                  <Plus size={14} /> New environment
                </Button>
              </EmptyState>
            )}
          </main>
        </div>
      </Panel>
    </div>
    </BodyPortal>
  );
}

type QuickScope = "environment" | "session" | "collection" | "global";

/** Title-bar eye: every variable this request can use, by scope, with values
 *  editable in place (Postman's "Quick look"). */
export function QuickLook() {
  const [open, setOpen] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  useEscape(open, () => setOpen(false));
  const envs = useStore((s) => s.envs);
  const activeEnvId = useStore((s) => s.activeEnvId);
  const scriptVars = useStore((s) => s.scriptVars);
  const globals = useStore((s) => s.globals);
  const setGlobals = useStore((s) => s.setGlobals);
  const collections = useStore((s) => s.collections);
  const source = useStore((s) => s.collectionSource);
  const updateCollection = useStore((s) => s.updateCollection);
  const refreshEnvs = useStore((s) => s.refreshEnvs);
  const env = envs.find((e) => e.id === activeEnvId);
  const col = source ? collections.find((c) => c.id === source.collectionId) : undefined;
  const anchorRef = useRef<HTMLDivElement>(null);

  // Names defined by a narrower scope shadow wider ones (shown struck through).
  const envKeys = new Set((env?.variables ?? []).filter((v) => v.enabled && v.key).map((v) => v.key));
  const sessionKeys = new Set(env ? [] : Object.keys(scriptVars));
  const colKeys = new Set((col?.variables ?? []).filter((v) => v.enabled && v.key).map((v) => v.key));
  const shadowed = (scope: QuickScope, key: string) =>
    scope === "global"
      ? envKeys.has(key) || sessionKeys.has(key) || colKeys.has(key)
      : scope === "collection"
        ? envKeys.has(key) || sessionKeys.has(key)
        : false;

  const saveRow = async (scope: QuickScope, key: string, value: string) => {
    const edit = (list: KeyValue[]) => list.map((v) => (v.key === key ? { ...v, value } : v));
    if (scope === "environment" && env) {
      await api.saveEnv({ ...env, variables: edit(env.variables) });
      await refreshEnvs();
    } else if (scope === "global") {
      await setGlobals(edit(globals));
    } else if (scope === "collection" && col) {
      await updateCollection(col.id, { variables: edit(col.variables ?? []) });
    } else if (scope === "session") {
      useStore.setState({ scriptVars: { ...scriptVars, [key]: value } });
    }
  };

  const sections: { scope: QuickScope; title: string; rows: KeyValue[]; empty: string }[] = [
    env
      ? { scope: "environment", title: `Environment · ${env.name}`, rows: env.variables, empty: "No variables in this environment." }
      : {
          scope: "session",
          title: "Session (no environment selected)",
          rows: Object.entries(scriptVars).map(([key, value]) => ({ enabled: true, key, value })),
          empty: "Values scripts set while no environment is selected appear here.",
        },
    ...(col
      ? [{ scope: "collection" as const, title: `Collection · ${col.name}`, rows: col.variables ?? [], empty: "No collection variables." }]
      : []),
    { scope: "global", title: "Globals", rows: globals, empty: "No global variables." },
  ];

  return (
    <div className="relative no-drag" ref={anchorRef}>
      <IconButton onClick={() => setOpen((o) => !o)} title="Quick look: variables in scope" aria-label="Quick look" aria-expanded={open}>
        <Eye size={15} />
      </IconButton>
      {open && (
        <AnchoredPanel anchor={anchorRef.current} onClose={() => setOpen(false)}>
          <div className="max-h-[70vh] w-[26rem] max-w-[90vw] overflow-auto rounded-lg border border-slate-200 bg-white p-2 shadow-xl dark:border-white/10 dark:bg-[#141925]">
            {sections.map((sec) => (
              <section key={sec.scope} className="mb-2 last:mb-0">
                <div className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">{sec.title}</div>
                {sec.rows.filter((r) => r.key).length === 0 ? (
                  <div className="px-1 pb-1 text-[11px] text-slate-400">{sec.empty}</div>
                ) : (
                  <div className="overflow-hidden rounded-md border border-slate-100 dark:border-white/[0.06]">
                    {sec.rows
                      .filter((r) => r.key)
                      .map((r) => (
                        <QuickRow
                          key={r.key}
                          row={r}
                          shadowed={shadowed(sec.scope, r.key) || !r.enabled}
                          shadowNote={!r.enabled ? "disabled" : "overridden by a narrower scope"}
                          onSave={(v) => saveRow(sec.scope, r.key, v)}
                        />
                      ))}
                  </div>
                )}
              </section>
            ))}
            <button
              onClick={() => {
                setManagerOpen(true);
                setOpen(false);
              }}
              className="mt-1 w-full rounded-md px-2 py-1.5 text-left text-xs text-indigo-500 transition hover:bg-slate-100 dark:hover:bg-white/[0.06]"
            >
              Edit environments & globals…
            </button>
          </div>
        </AnchoredPanel>
      )}
      {managerOpen && <EnvManagerModal onClose={() => setManagerOpen(false)} />}
    </div>
  );
}

function QuickRow({
  row,
  shadowed,
  shadowNote,
  onSave,
}: {
  row: KeyValue;
  shadowed: boolean;
  shadowNote: string;
  onSave: (value: string) => Promise<void> | void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(row.value);
  const [reveal, setReveal] = useState(false);
  const commit = async () => {
    setEditing(false);
    if (draft !== row.value) await onSave(draft);
  };
  return (
    <div className="flex items-center gap-2 border-b border-slate-100 px-2 py-1 text-xs last:border-0 dark:border-white/[0.05]">
      <span
        className={cx("w-[38%] shrink-0 truncate font-mono", shadowed ? "text-slate-400 line-through" : "text-slate-700 dark:text-slate-200")}
        title={shadowed ? `${row.key} — ${shadowNote}` : row.key}
      >
        {row.key}
      </span>
      {editing ? (
        <input
          autoFocus
          value={draft}
          type={row.secret && !reveal ? "password" : "text"}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") void commit();
            if (e.key === "Escape") {
              e.preventDefault(); // cancel the edit, keep the panel open
              setDraft(row.value);
              setEditing(false);
            }
          }}
          aria-label={`Value of ${row.key}`}
          className="min-w-0 flex-1 rounded border border-indigo-400 bg-white px-1 py-0.5 font-mono text-xs text-slate-800 outline-none dark:bg-white/[0.04] dark:text-slate-100"
        />
      ) : (
        <button
          onClick={() => {
            setDraft(row.value);
            setEditing(true);
          }}
          title="Click to edit"
          className="min-w-0 flex-1 truncate rounded px-1 py-0.5 text-left font-mono text-slate-600 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-white/[0.06]"
        >
          {row.value === "" ? (
            <span className="text-slate-400">(empty)</span>
          ) : row.secret && !reveal ? (
            "•".repeat(Math.min(Math.max(row.value.length, 6), 16))
          ) : (
            row.value
          )}
        </button>
      )}
      {row.secret && (
        <IconButton onClick={() => setReveal((v) => !v)} title={reveal ? "Hide value" : "Show value"} aria-label={reveal ? "Hide value" : "Show value"}>
          {reveal ? <EyeOff size={12} /> : <Eye size={12} />}
        </IconButton>
      )}
    </div>
  );
}
