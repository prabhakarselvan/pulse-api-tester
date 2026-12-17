import { useEffect, useState } from "react";
import { Cookie as CookieIcon, RefreshCw, Trash2 } from "lucide-react";
import * as api from "../lib/api";
import type { Cookie } from "../lib/api";
import { BodyPortal, Button, cx, EmptyState, IconButton, Panel } from "./ui";

/** Title-bar control: open the cookie jar manager. */
export function CookieControl() {
  const [open, setOpen] = useState(false);
  return (
    <div className="no-drag">
      <IconButton onClick={() => setOpen(true)} title="Cookies" aria-label="Cookies">
        <CookieIcon size={15} />
      </IconButton>
      {open && <CookieModal onClose={() => setOpen(false)} />}
    </div>
  );
}

function expiryLabel(expires: number | null): string {
  if (expires == null) return "Session";
  const d = new Date(expires);
  if (Number.isNaN(d.getTime())) return "Session";
  return d.toLocaleString();
}

function CookieModal({ onClose }: { onClose: () => void }) {
  const [cookies, setCookies] = useState<Cookie[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    setLoading(true);
    try {
      const [cs, en] = await Promise.all([api.listCookies(), api.cookiesEnabled()]);
      setCookies(cs);
      setEnabled(en);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    refresh();
  }, []);

  const toggle = async () => {
    const next = !enabled;
    setEnabled(next);
    await api.setCookiesEnabled(next);
  };

  const removeOne = async (c: Cookie) => {
    await api.deleteCookie(c.domain, c.path, c.name);
    setCookies((cs) => cs.filter((x) => !(x.domain === c.domain && x.path === c.path && x.name === c.name)));
  };

  const clearAll = async () => {
    await api.clearCookies();
    setCookies([]);
  };

  // Group by domain for a tidy, Postman-like layout.
  const byDomain = cookies.reduce<Record<string, Cookie[]>>((acc, c) => {
    (acc[c.domain] ||= []).push(c);
    return acc;
  }, {});
  const domains = Object.keys(byDomain).sort();

  return (
    <BodyPortal>
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm"
      onClick={onClose}
    >
      <Panel className="flex h-[30rem] w-[46rem] max-w-[92vw] flex-col overflow-hidden p-0 shadow-2xl">
        <div onClick={(e) => e.stopPropagation()} className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2.5 dark:border-white/[0.08]">
            <div className="flex items-center gap-2">
              <CookieIcon size={15} className="text-indigo-400" />
              <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                Cookie jar
              </span>
              <span className="text-[11px] text-slate-400">
                {cookies.length} cookie{cookies.length === 1 ? "" : "s"}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                <input type="checkbox" checked={enabled} onChange={toggle} />
                Auto-capture &amp; send
              </label>
              <IconButton onClick={refresh} title="Refresh" aria-label="Refresh">
                <RefreshCw size={13} className={cx(loading && "animate-spin")} />
              </IconButton>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-auto p-3">
            {cookies.length === 0 ? (
              <EmptyState
                icon={<CookieIcon size={30} strokeWidth={1.3} />}
                title="No cookies yet"
                subtitle="Cookies from responses (including login redirects) are captured here and sent automatically on matching requests."
              />
            ) : (
              <div className="space-y-4">
                {domains.map((domain) => (
                  <div key={domain}>
                    <div className="mb-1 flex items-center gap-2">
                      <span className="font-mono text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                        {domain}
                      </span>
                    </div>
                    <div className="overflow-hidden rounded-lg border border-slate-200 dark:border-white/[0.08]">
                      <table className="w-full table-fixed text-left text-[11px]">
                        <thead className="bg-slate-50 text-slate-400 dark:bg-white/[0.03]">
                          <tr>
                            <th className="w-[22%] px-2 py-1 font-medium">Name</th>
                            <th className="w-[30%] px-2 py-1 font-medium">Value</th>
                            <th className="w-[14%] px-2 py-1 font-medium">Path</th>
                            <th className="w-[16%] px-2 py-1 font-medium">Expires</th>
                            <th className="w-[12%] px-2 py-1 font-medium">Flags</th>
                            <th className="w-[6%] px-2 py-1" />
                          </tr>
                        </thead>
                        <tbody>
                          {byDomain[domain].map((c, i) => (
                            <tr
                              key={`${c.name}-${c.path}-${i}`}
                              className="border-t border-slate-100 dark:border-white/[0.05]"
                            >
                              <td className="truncate px-2 py-1 font-mono font-semibold text-slate-700 dark:text-slate-200" title={c.name}>
                                {c.name}
                              </td>
                              <td className="truncate px-2 py-1 font-mono text-slate-500 dark:text-slate-400" title={c.value}>
                                {c.value}
                              </td>
                              <td className="truncate px-2 py-1 text-slate-500 dark:text-slate-400" title={c.path}>
                                {c.path}
                              </td>
                              <td className="truncate px-2 py-1 text-slate-500 dark:text-slate-400" title={expiryLabel(c.expires)}>
                                {expiryLabel(c.expires)}
                              </td>
                              <td className="px-2 py-1 text-slate-400">
                                {[c.secure && "Secure", c.httpOnly && "HttpOnly", c.sameSite]
                                  .filter(Boolean)
                                  .join(", ") || "—"}
                              </td>
                              <td className="px-2 py-1 text-right">
                                <button
                                  onClick={() => removeOne(c)}
                                  aria-label="Delete cookie"
                                  className="text-slate-400 transition hover:text-rose-500"
                                >
                                  <Trash2 size={12} />
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between border-t border-slate-200 px-4 py-2.5 dark:border-white/[0.08]">
            <span className="text-[11px] text-slate-400">
              Session jar — cleared when Pulse quits.
            </span>
            <div className="flex gap-2">
              {cookies.length > 0 && (
                <Button variant="ghost" className="text-rose-500" onClick={clearAll}>
                  Clear all
                </Button>
              )}
              <Button variant="primary" onClick={onClose}>
                Done
              </Button>
            </div>
          </div>
        </div>
      </Panel>
    </div>
    </BodyPortal>
  );
}
