import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Variable } from "lucide-react";
import { useStore } from "../store";
import * as api from "../lib/api";
import type { KeyValue } from "../lib/types";
import { Button, cx } from "./ui";

export interface TextSelection {
  text: string;
  /** Line text before the selection (used to guess a name from a JSON key). */
  before: string;
  left: number;
  top: number;
  bottom: number;
}

type Target = "environment" | "collection" | "global";

/** Strip the quotes of a selected JSON string literal. */
function cleanValue(text: string): string {
  const t = text.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      const v = JSON.parse(t);
      if (typeof v === "string") return v;
    } catch {
      /* not a JSON string: keep as selected */
    }
  }
  return t;
}

/** `"access_token": "` before the selection → "access_token". */
function guessName(before: string): string {
  const m = /"([A-Za-z_$][\w$.-]*)"\s*:\s*"?$/.exec(before) ?? /([A-Za-z_$][\w$-]*)\s*[:=]\s*"?$/.exec(before);
  return m ? m[1] : "";
}

function upsert(list: KeyValue[], key: string, value: string): KeyValue[] {
  return list.some((v) => v.key === key)
    ? list.map((v) => (v.key === key ? { ...v, value, enabled: true } : v))
    : [...list, { enabled: true, key, value }];
}

/** Floating "Set as variable" action for a text selection (response body),
 *  saving the value to the environment, the request's collection or globals. */
export function SetVariableFromSelection({ sel, onDismiss }: { sel: TextSelection | null; onDismiss: () => void }) {
  const envs = useStore((s) => s.envs);
  const activeEnvId = useStore((s) => s.activeEnvId);
  const collections = useStore((s) => s.collections);
  const source = useStore((s) => s.collectionSource);
  const globals = useStore((s) => s.globals);
  const setGlobals = useStore((s) => s.setGlobals);
  const updateCollection = useStore((s) => s.updateCollection);
  const refreshEnvs = useStore((s) => s.refreshEnvs);
  const env = envs.find((e) => e.id === activeEnvId);
  const col = source ? collections.find((c) => c.id === source.collectionId) : undefined;

  const targets = useMemo(
    () =>
      [
        env ? { value: "environment" as const, label: `Environment · ${env.name}` } : null,
        col ? { value: "collection" as const, label: `Collection · ${col.name}` } : null,
        { value: "global" as const, label: "Globals" },
      ].filter(Boolean) as { value: Target; label: string }[],
    [env, col],
  );

  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState("");
  const [target, setTarget] = useState<Target>("global");
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const value = sel ? cleanValue(sel.text) : "";

  // A different selection starts fresh (focus moving into the form doesn't).
  const defaultTarget = targets[0]?.value ?? "global";
  const selText = sel?.text;
  const selBefore = sel?.before;
  useEffect(() => {
    setFormOpen(false);
    setError(null);
    if (selText !== undefined) {
      setName(guessName(selBefore ?? ""));
      setTarget(defaultTarget);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selText, selBefore]);

  useEffect(() => {
    if (!formOpen) return;
    const close = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) {
        setFormOpen(false);
        onDismiss();
      }
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [formOpen, onDismiss]);

  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(null), 2500);
    return () => clearTimeout(t);
  }, [saved]);

  const save = async () => {
    const key = name.trim();
    if (!key || /[{}\s]/.test(key)) {
      setError("Use a name without spaces or braces.");
      return;
    }
    try {
      if (target === "environment" && env) {
        await api.saveEnv({ ...env, variables: upsert(env.variables, key, value) });
        await refreshEnvs();
      } else if (target === "collection" && col) {
        await updateCollection(col.id, { variables: upsert(col.variables ?? [], key, value) });
      } else {
        await setGlobals(upsert(globals, key, value));
      }
      setSaved(`Saved {{${key}}} to ${targets.find((t) => t.value === target)?.label ?? "Globals"}`);
      setFormOpen(false);
      onDismiss();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const toast =
    saved &&
    createPortal(
      <div
        role="status"
        className="fixed bottom-4 left-1/2 z-[70] -translate-x-1/2 rounded-lg bg-slate-900 px-3 py-2 text-xs text-white shadow-xl dark:bg-slate-100 dark:text-slate-900"
      >
        {saved}
      </div>,
      document.body,
    );

  if (!sel) return toast || null;
  const left = Math.max(8, Math.min(sel.left, window.innerWidth - 300));
  const below = sel.top < 90;
  return (
    <>
      {toast}
      {createPortal(
        <div
          ref={boxRef}
          style={{ position: "fixed", left, top: below ? sel.bottom + 6 : sel.top - 6, transform: below ? undefined : "translateY(-100%)" }}
          className="z-[60]"
          onMouseDown={(e) => e.stopPropagation()}
        >
          {!formOpen ? (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()} // keep the editor selection
              onClick={() => setFormOpen(true)}
              className="inline-flex items-center gap-1 rounded-md bg-indigo-500 px-2 py-1 text-[11px] font-medium text-white shadow-lg transition hover:bg-indigo-600"
            >
              <Variable size={12} /> Set as variable
            </button>
          ) : (
            <div className="w-72 space-y-2 rounded-lg border border-slate-200 bg-white p-3 text-xs shadow-xl dark:border-white/10 dark:bg-[#141922]">
              <div className="font-semibold text-slate-700 dark:text-slate-200">Set as variable</div>
              <div className="max-h-16 overflow-auto break-all rounded bg-slate-50 px-2 py-1 font-mono text-[11px] text-slate-600 dark:bg-white/[0.04] dark:text-slate-300">
                {value}
              </div>
              <label className="block">
                <span className="mb-0.5 block text-[11px] text-slate-500">Name</span>
                <input
                  autoFocus
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void save();
                    if (e.key === "Escape") onDismiss();
                  }}
                  placeholder="variable_name"
                  className="w-full rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-xs text-slate-800 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100"
                />
              </label>
              <label className="block">
                <span className="mb-0.5 block text-[11px] text-slate-500">Save to</span>
                <select
                  value={target}
                  onChange={(e) => setTarget(e.target.value as Target)}
                  className="w-full rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-[#141922] dark:text-slate-100"
                >
                  {targets.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>
              {error && <div className="text-[11px] text-rose-500">{error}</div>}
              <div className={cx("flex justify-end gap-2")}>
                <Button variant="ghost" onClick={onDismiss}>
                  Cancel
                </Button>
                <Button variant="primary" onClick={save} disabled={!name.trim()}>
                  Save
                </Button>
              </div>
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
