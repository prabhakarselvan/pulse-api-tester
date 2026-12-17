import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Lock } from "lucide-react";
import { useStore } from "../store";
import { defaultRequestHeaders } from "../lib/api";
import { autoHeaders, FALLBACK_DEFAULTS } from "../lib/autoHeaders";
import type { KeyValue } from "../lib/types";
import { cx } from "./ui";

// Asked once per session: the exact defaults the backend adds.
let defaultsPromise: Promise<KeyValue[]> | null = null;
function useDefaults(): KeyValue[] {
  const [defaults, setDefaults] = useState<KeyValue[]>(FALLBACK_DEFAULTS);
  useEffect(() => {
    let alive = true;
    defaultsPromise ??= defaultRequestHeaders().catch(() => FALLBACK_DEFAULTS);
    defaultsPromise.then((d) => alive && Array.isArray(d) && d.length && setDefaults(d));
    return () => {
      alive = false;
    };
  }, []);
  return defaults;
}

/** The headers Pulse adds when sending (Postman's hidden headers), with
 *  per-request switches for the optional ones. */
export function AutoHeaders() {
  const request = useStore((s) => s.request);
  const patch = useStore((s) => s.patch);
  const defaults = useDefaults();
  const [open, setOpen] = useState(false);
  const rows = useMemo(() => autoHeaders(request, defaults), [request, defaults]);
  const active = rows.filter((r) => !r.disabled && !r.overridden).length;

  const toggle = (name: string, on: boolean) => {
    const cur = request.disabledAutoHeaders ?? [];
    const rest = cur.filter((n) => n.toLowerCase() !== name.toLowerCase());
    patch({ disabledAutoHeaders: on ? rest : [...rest, name] });
  };

  return (
    <div className="mb-2 rounded-lg border border-slate-200 dark:border-white/[0.07]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="no-drag flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-[11px] text-slate-500 transition hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span className="font-medium">Auto-generated headers</span>
        <span className="rounded-full bg-slate-100 px-1.5 text-[10px] dark:bg-white/[0.06]">{active}</span>
        {!open && <span className="truncate text-slate-400">Host, User-Agent, Accept… added when you send</span>}
      </button>
      {open && (
        <div className="border-t border-slate-100 dark:border-white/[0.05]">
          <p className="px-3 py-1.5 text-[11px] text-slate-400">
            Pulse adds these when it sends. Untick one to leave it out, or add a header with the same name below to
            replace it.
          </p>
          {rows.map((r) => (
            <div
              key={r.name}
              className="flex items-center gap-2 border-t border-slate-100 px-2 py-1 text-xs dark:border-white/[0.04]"
            >
              {r.toggleable ? (
                <input
                  type="checkbox"
                  checked={!r.disabled}
                  disabled={r.overridden}
                  onChange={(e) => toggle(r.name, e.target.checked)}
                  aria-label={`Send ${r.name}`}
                  className="no-drag h-3.5 w-3.5 shrink-0 cursor-pointer accent-indigo-500 disabled:opacity-40"
                />
              ) : (
                <Lock size={11} className="mx-[1px] shrink-0 text-slate-300 dark:text-slate-600" aria-label="Always sent" />
              )}
              <span
                className={cx(
                  "w-[34%] shrink-0 truncate font-mono",
                  r.disabled || r.overridden ? "text-slate-400 line-through" : "text-slate-700 dark:text-slate-200",
                )}
              >
                {r.name}
              </span>
              <span
                className={cx("min-w-0 flex-1 truncate font-mono", r.disabled || r.overridden ? "text-slate-400 line-through" : "text-slate-500 dark:text-slate-400")}
                title={r.value}
              >
                {r.value}
              </span>
              <span className="hidden shrink-0 text-[10px] text-slate-400 md:inline">
                {r.overridden ? "replaced by your header" : r.disabled ? "not sent" : r.note}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
