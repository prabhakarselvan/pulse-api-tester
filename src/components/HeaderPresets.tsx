import { useEffect, useRef, useState } from "react";
import { ChevronDown, Trash2 } from "lucide-react";
import { useStore } from "../store";
import { getUiPref, setUiPref } from "../lib/api";
import type { KeyValue } from "../lib/types";
import { AnchoredPanel, Button } from "./ui";

interface Preset {
  name: string;
  headers: KeyValue[];
}

const KEY = "headerPresets";
let cache: Preset[] | null = null;

async function loadPresets(): Promise<Preset[]> {
  if (cache) return cache;
  try {
    const raw = await getUiPref(KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    cache = Array.isArray(parsed) ? parsed.filter((p) => p && typeof p.name === "string" && Array.isArray(p.headers)) : [];
  } catch {
    cache = [];
  }
  return cache;
}

/** Named groups of headers (Postman "presets"): add one in a click, or save
 *  the current headers as a new one. */
export function HeaderPresets() {
  const headers = useStore((s) => s.request.headers);
  const patch = useStore((s) => s.patch);
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [name, setName] = useState("");
  const [armed, setArmed] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (open) void loadPresets().then(setPresets);
  }, [open]);

  const persist = async (next: Preset[]) => {
    cache = next;
    setPresets(next);
    await setUiPref(KEY, JSON.stringify(next));
  };

  const usable = headers.filter((h) => h.key.trim());

  const apply = (p: Preset) => {
    // Add or replace by name (case-insensitive), keeping the other headers.
    const byKey = new Map(p.headers.map((h) => [h.key.toLowerCase(), h]));
    const kept = headers.filter((h) => !byKey.has(h.key.toLowerCase()));
    patch({ headers: [...kept, ...p.headers.map((h) => ({ ...h, enabled: true }))] });
    setNote(`Added ${p.headers.length} header${p.headers.length === 1 ? "" : "s"} from “${p.name}”.`);
    setTimeout(() => setNote(null), 2500);
    setOpen(false);
  };

  const saveCurrent = async () => {
    const n = name.trim();
    if (!n || !usable.length) return;
    const next = [...presets.filter((p) => p.name !== n), { name: n, headers: usable.map(({ key, value, description }) => ({ enabled: true, key, value, ...(description ? { description } : {}) })) }];
    await persist(next.sort((a, b) => a.name.localeCompare(b.name)));
    setName("");
  };

  const remove = async (p: Preset) => {
    if (armed !== p.name) {
      setArmed(p.name);
      setTimeout(() => setArmed((a) => (a === p.name ? null : a)), 3000);
      return;
    }
    setArmed(null);
    await persist(presets.filter((x) => x.name !== p.name));
  };

  return (
    <>
      <button
        ref={anchor}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="no-drag inline-flex items-center gap-0.5 text-[11px] text-slate-400 transition hover:text-indigo-500"
      >
        Presets <ChevronDown size={11} />
      </button>
      {note && <span className="ml-2 text-[11px] text-emerald-500">{note}</span>}
      {open && (
        <AnchoredPanel anchor={anchor.current} onClose={() => setOpen(false)}>
          <div className="w-72 rounded-lg border border-slate-200 bg-white p-2 text-xs shadow-xl dark:border-white/10 dark:bg-[#141922]">
            {presets.length === 0 ? (
              <p className="px-1 pb-2 text-[11px] text-slate-400">
                No presets yet. Save headers you use often (auth, tracing, tenant…) to add them in one click.
              </p>
            ) : (
              <div className="mb-2 max-h-60 overflow-auto">
                {presets.map((p) => (
                  <div key={p.name} className="group flex items-center gap-1 rounded-md hover:bg-slate-100 dark:hover:bg-white/[0.05]">
                    <button
                      onClick={() => apply(p)}
                      title={p.headers.map((h) => `${h.key}: ${h.value}`).join("\n")}
                      className="min-w-0 flex-1 truncate px-2 py-1.5 text-left text-slate-700 dark:text-slate-200"
                    >
                      {p.name}
                      <span className="ml-1.5 text-[10px] text-slate-400">{p.headers.length}</span>
                    </button>
                    <button
                      onClick={() => void remove(p)}
                      title={armed === p.name ? "Click again to delete" : "Delete preset"}
                      aria-label={`Delete preset ${p.name}`}
                      className={armed === p.name ? "px-2 text-rose-500" : "px-2 text-slate-400 opacity-0 transition group-hover:opacity-100 hover:text-rose-500"}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="space-y-1.5 border-t border-slate-100 pt-2 dark:border-white/[0.06]">
              <div className="text-[11px] text-slate-500">
                Save the current {usable.length} header{usable.length === 1 ? "" : "s"} as a preset
              </div>
              <div className="flex gap-1.5">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void saveCurrent()}
                  placeholder="Preset name"
                  aria-label="Preset name"
                  className="min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100"
                />
                <Button variant="primary" onClick={saveCurrent} disabled={!name.trim() || !usable.length}>
                  Save
                </Button>
              </div>
            </div>
          </div>
        </AnchoredPanel>
      )}
    </>
  );
}
