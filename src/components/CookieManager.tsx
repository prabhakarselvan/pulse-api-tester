import { useEffect, useState } from "react";
import { Cookie as CookieIcon, Plus, RefreshCw, Trash2 } from "lucide-react";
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


  // Add / edit: null = closed, otherwise the form (editing = the original).
  const [form, setForm] = useState<CookieDraft | null>(null);
  const [editing, setEditing] = useState<Cookie | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // Escape closes the add/edit form first, then the dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (form) {
        setForm(null);
        setEditing(null);
      } else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  const openForm = (c?: Cookie) => {
    setFormError(null);
    setEditing(c ?? null);
    setForm(
      c
        ? {
            domain: c.domain,
            path: c.path || "/",
            name: c.name,
            value: c.value,
            expires: c.expires ? toLocalInput(c.expires) : "",
            secure: c.secure,
            httpOnly: c.httpOnly,
            subdomains: !c.hostOnly,
            sameSite: c.sameSite || "",
          }
        : { domain: domains[0] ?? "", path: "/", name: "", value: "", expires: "", secure: false, httpOnly: false, subdomains: false, sameSite: "" },
    );
  };
  const saveForm = async () => {
    if (!form) return;
    const domain = form.domain.trim().replace(/^\./, "").toLowerCase();
    const name = form.name.trim();
    if (!domain || !name) {
      setFormError("A cookie needs a domain and a name.");
      return;
    }
    const attrs = [`${name}=${form.value}`, `Path=${form.path.trim() || "/"}`];
    if (form.subdomains) attrs.push(`Domain=${domain}`);
    if (form.expires) attrs.push(`Expires=${new Date(form.expires).toUTCString()}`);
    if (form.secure) attrs.push("Secure");
    if (form.httpOnly) attrs.push("HttpOnly");
    if (form.sameSite) attrs.push(`SameSite=${form.sameSite}`);
    try {
      // Renaming or moving a cookie replaces the old one.
      if (editing && (editing.name !== name || editing.domain !== domain || editing.path !== (form.path.trim() || "/"))) {
        await api.deleteCookie(editing.domain, editing.path, editing.name);
      }
      await api.setCookie(`https://${domain}${(form.path.trim() || "/").startsWith("/") ? form.path.trim() || "/" : "/" + form.path.trim()}`, attrs.join("; "));
      setForm(null);
      setEditing(null);
      await refresh();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e));
    }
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
              <Button variant="subtle" onClick={() => openForm()} className="px-2 py-1 text-[11px]">
                <Plus size={12} /> Add cookie
              </Button>
            </div>
          </div>
          {form && (
            <CookieForm
              draft={form}
              onChange={(p) => setForm({ ...form, ...p })}
              onSave={saveForm}
              onCancel={() => {
                setForm(null);
                setEditing(null);
              }}
              error={formError}
              editing={!!editing}
            />
          )}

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
                              <td className="truncate px-2 py-1 font-mono font-semibold text-slate-700 dark:text-slate-200" title={`Edit ${c.name}`}>
                                <button onClick={() => openForm(c)} className="max-w-full truncate hover:text-indigo-500 hover:underline">
                                  {c.name}
                                </button>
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

interface CookieDraft {
  domain: string;
  path: string;
  name: string;
  value: string;
  /** datetime-local value; empty = session cookie. */
  expires: string;
  secure: boolean;
  httpOnly: boolean;
  /** Send to subdomains too (a Domain attribute). */
  subdomains: boolean;
  sameSite: string;
}

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function CookieForm({
  draft,
  onChange,
  onSave,
  onCancel,
  error,
  editing,
}: {
  draft: CookieDraft;
  onChange: (p: Partial<CookieDraft>) => void;
  onSave: () => void;
  onCancel: () => void;
  error: string | null;
  editing: boolean;
}) {
  const field =
    "no-drag w-full rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-[11px] text-slate-800 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100";
  const label = "mb-0.5 block text-[10px] font-medium uppercase tracking-wide text-slate-400";
  return (
    <div className="space-y-2 border-b border-slate-200 bg-slate-50/60 px-4 py-3 text-[11px] dark:border-white/[0.08] dark:bg-white/[0.02]">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <label className="col-span-2">
          <span className={label}>Domain</span>
          <input autoFocus={!editing} value={draft.domain} onChange={(e) => onChange({ domain: e.target.value })} placeholder="api.example.com" aria-label="Cookie domain" className={field} />
        </label>
        <label>
          <span className={label}>Path</span>
          <input value={draft.path} onChange={(e) => onChange({ path: e.target.value })} placeholder="/" aria-label="Cookie path" className={field} />
        </label>
        <label>
          <span className={label}>Expires</span>
          <input type="datetime-local" value={draft.expires} onChange={(e) => onChange({ expires: e.target.value })} aria-label="Cookie expiry" className={field} />
        </label>
        <label>
          <span className={label}>Name</span>
          <input autoFocus={editing} value={draft.name} onChange={(e) => onChange({ name: e.target.value })} placeholder="session" aria-label="Cookie name" className={field} />
        </label>
        <label className="col-span-2 sm:col-span-3">
          <span className={label}>Value</span>
          <input value={draft.value} onChange={(e) => onChange({ value: e.target.value })} aria-label="Cookie value" className={field} />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-4 text-slate-600 dark:text-slate-300">
        {(
          [
            ["secure", "Secure (https only)"],
            ["httpOnly", "HttpOnly"],
            ["subdomains", "Include subdomains"],
          ] as const
        ).map(([k, text]) => (
          <label key={k} className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={draft[k]} onChange={(e) => onChange({ [k]: e.target.checked })} className="accent-indigo-500" />
            {text}
          </label>
        ))}
        <label className="flex items-center gap-1.5">
          SameSite
          <select value={draft.sameSite} onChange={(e) => onChange({ sameSite: e.target.value })} aria-label="SameSite" className="rounded border border-slate-200 bg-white px-1 py-0.5 dark:border-white/10 dark:bg-[#141922]">
            <option value="">—</option>
            <option value="Lax">Lax</option>
            <option value="Strict">Strict</option>
            <option value="None">None</option>
          </select>
        </label>
        <span className="ml-auto flex items-center gap-2">
          {error && <span className="text-rose-500">{error}</span>}
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onSave}>
            {editing ? "Save cookie" : "Add cookie"}
          </Button>
        </span>
      </div>
    </div>
  );
}
