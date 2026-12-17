import { useEffect, useState } from "react";
import { FileUp, Plus, Settings, Trash2, X } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { detectSystemProxy, getNetSettings, readTextFile, setNetSettings, type NetSettings } from "../lib/api";
import { BodyPortal, Button, IconButton, Panel, Segmented, cx } from "./ui";
import { useStore } from "../store";

export const OPEN_SETTINGS_EVENT = "pulse:open-settings";

/** Title-bar gear that opens the app Settings. */
export function SettingsButton() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen);
  }, []);
  return (
    <>
      <IconButton onClick={() => setOpen(true)} title="Settings (certificates, proxy, limits)" aria-label="Settings">
        <Settings size={15} />
      </IconButton>
      {open && <SettingsModal onClose={() => setOpen(false)} />}
    </>
  );
}

type Tab = "general" | "certs" | "proxy" | "responses";

const EMPTY: NetSettings = { caPem: "", clientCerts: [], proxyMode: "", proxyUrl: "", proxyBypass: "", maxResponseMb: null };

async function pickText(title: string): Promise<string | null> {
  const picked = await openDialog({ multiple: false, title, filters: [{ name: "PEM / certificate", extensions: ["pem", "crt", "cer", "key", "txt"] }] });
  const path = Array.isArray(picked) ? picked[0] : picked;
  return path ? readTextFile(path) : null;
}

const area =
  "no-drag w-full resize-y rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-[11px] leading-relaxed text-slate-800 outline-none placeholder:text-slate-400 focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100";
const input =
  "no-drag w-full rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100";

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<Tab>("general");
  const autosave = useStore((st) => st.autosave);
  const setAutosave = useStore((st) => st.setAutosave);
  const [s, setS] = useState<NetSettings>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [system, setSystem] = useState<Record<string, string> | null>(null);
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getNetSettings()
      .then((v) => setS({ ...EMPTY, ...v, clientCerts: v.clientCerts ?? [] }))
      .catch(() => {})
      .finally(() => setLoaded(true));
    detectSystemProxy().then(setSystem).catch(() => setSystem({}));
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const set = (p: Partial<NetSettings>) => setS((cur) => ({ ...cur, ...p }));
  const setCert = (i: number, p: Partial<NetSettings["clientCerts"][number]>) =>
    set({ clientCerts: s.clientCerts.map((c, k) => (k === i ? { ...c, ...p } : c)) });

  const save = async () => {
    setBusy(true);
    setNote(null);
    try {
      await setNetSettings({ ...s, clientCerts: s.clientCerts.filter((c) => c.host.trim() || c.certPem.trim()) });
      setNote({ text: "Saved — new connections use these settings.", ok: true });
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : String(e), ok: false });
    } finally {
      setBusy(false);
    }
  };

  const maxMb = s.maxResponseMb ?? 100;

  return (
    <BodyPortal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm" onClick={onClose}>
        <Panel className="flex h-[min(36rem,90vh)] w-[46rem] max-w-[94vw] flex-col p-0 shadow-2xl">
          <div onClick={(e) => e.stopPropagation()} className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center gap-3 border-b border-slate-200 px-4 py-3 dark:border-white/[0.08]">
              <Settings size={14} className="text-indigo-400" />
              <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">Settings</span>
              <Segmented
                options={[
                  { value: "general", label: "General" },
                  { value: "certs", label: "Certificates" },
                  { value: "proxy", label: "Proxy" },
                  { value: "responses", label: "Responses" },
                ]}
                value={tab}
                onChange={setTab}
              />
              <button onClick={onClose} aria-label="Close settings" className="ml-auto rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-white/[0.06]">
                <X size={16} />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4 text-xs text-slate-600 dark:text-slate-300">
              {tab === "general" ? (
                <section className="space-y-3">
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-slate-200 p-2.5 dark:border-white/[0.07]">
                    <input type="checkbox" checked={autosave} onChange={(e) => setAutosave(e.target.checked)} aria-label="Autosave" className="mt-0.5 accent-indigo-500" />
                    <span>
                      <span className="font-medium text-slate-700 dark:text-slate-200">Autosave requests</span>
                      <span className="block text-[11px] text-slate-400">
                        Requests that already live in a collection or in Saved are saved a moment after you stop editing. New
                        requests still ask where to go. ⌘S always saves in place; ⇧⌘S saves a copy somewhere else.
                      </span>
                    </span>
                  </label>
                </section>
              ) : !loaded ? null : tab === "certs" ? (
                <>
                  <section className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <h3 className="font-semibold text-slate-700 dark:text-slate-200">Trusted CA certificates</h3>
                      <button
                        onClick={async () => {
                          const t = await pickText("Choose a CA certificate");
                          if (t) set({ caPem: s.caPem.trim() ? `${s.caPem.trim()}\n${t}` : t });
                        }}
                        className="flex items-center gap-1 text-indigo-500 hover:underline"
                      >
                        <FileUp size={12} /> Add from file…
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-400">
                      Trusted in addition to the built-in roots and your macOS keychain — for a company or self-signed CA.
                    </p>
                    <textarea value={s.caPem} onChange={(e) => set({ caPem: e.target.value })} rows={5} placeholder={"-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----"} spellCheck={false} aria-label="CA certificates" className={area} />
                  </section>
                  <section className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h3 className="font-semibold text-slate-700 dark:text-slate-200">Client certificates (mutual TLS)</h3>
                      <button onClick={() => set({ clientCerts: [...s.clientCerts, { host: "", certPem: "", keyPem: "" }] })} className="flex items-center gap-1 text-indigo-500 hover:underline">
                        <Plus size={12} /> Add certificate
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-400">
                      Sent to matching hosts when a request doesn't set its own certificate (Network tab).
                    </p>
                    {s.clientCerts.length === 0 && <div className="rounded-lg border border-dashed border-slate-300 p-3 text-center text-slate-400 dark:border-white/10">No client certificates.</div>}
                    {s.clientCerts.map((c, i) => (
                      <div key={i} className="space-y-1.5 rounded-lg border border-slate-200 p-2 dark:border-white/[0.07]">
                        <div className="flex items-center gap-2">
                          <input value={c.host} onChange={(e) => setCert(i, { host: e.target.value })} placeholder="api.example.com, *.example.com or host:port" aria-label="Certificate host" className={input} />
                          <IconButton onClick={() => set({ clientCerts: s.clientCerts.filter((_, k) => k !== i) })} aria-label="Remove certificate">
                            <Trash2 size={13} />
                          </IconButton>
                        </div>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {(["certPem", "keyPem"] as const).map((field) => (
                            <div key={field} className="space-y-1">
                              <div className="flex items-center justify-between text-[11px] text-slate-500">
                                <span>{field === "certPem" ? "Certificate (PEM)" : "Private key (PEM)"}</span>
                                <button
                                  onClick={async () => {
                                    const t = await pickText(field === "certPem" ? "Choose the certificate" : "Choose the private key");
                                    if (t) setCert(i, { [field]: t });
                                  }}
                                  className="text-indigo-500 hover:underline"
                                >
                                  Load file…
                                </button>
                              </div>
                              <textarea value={c[field]} onChange={(e) => setCert(i, { [field]: e.target.value })} rows={3} spellCheck={false} aria-label={field === "certPem" ? "Client certificate" : "Client key"} className={area} />
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </section>
                </>
              ) : tab === "proxy" ? (
                <section className="space-y-3">
                  {(
                    [
                      ["", "No app-wide proxy", "Each request can still set its own proxy in its Network tab."],
                      ["system", "Use the system proxy", "From HTTPS_PROXY / HTTP_PROXY or your macOS network settings."],
                      ["custom", "Use this proxy", "For every request that doesn't set its own."],
                    ] as const
                  ).map(([value, title, desc]) => (
                    <label key={value} className={cx("flex cursor-pointer items-start gap-2 rounded-lg border p-2.5", s.proxyMode === value ? "border-indigo-400 bg-indigo-500/5" : "border-slate-200 dark:border-white/[0.07]")}>
                      <input type="radio" name="proxy-mode" checked={s.proxyMode === value} onChange={() => set({ proxyMode: value })} className="mt-0.5 accent-indigo-500" />
                      <span>
                        <span className="font-medium text-slate-700 dark:text-slate-200">{title}</span>
                        <span className="block text-[11px] text-slate-400">{desc}</span>
                        {value === "system" && system && (
                          <span className="mt-0.5 block font-mono text-[11px] text-slate-500">
                            {system.https || system.http ? `Detected: ${system.https ?? system.http}` : "No system proxy is set on this Mac."}
                          </span>
                        )}
                      </span>
                    </label>
                  ))}
                  {s.proxyMode === "custom" && (
                    <input value={s.proxyUrl} onChange={(e) => set({ proxyUrl: e.target.value })} placeholder="http://proxy.example.com:8080 (user:pass@ supported)" aria-label="Proxy URL" className={input} />
                  )}
                  {s.proxyMode !== "" && (
                    <label className="block space-y-1">
                      <span className="text-[11px] text-slate-500">Skip the proxy for (comma-separated; localhost always skips)</span>
                      <input value={s.proxyBypass} onChange={(e) => set({ proxyBypass: e.target.value })} placeholder="*.internal.example.com, 10.*, api.local" aria-label="Proxy bypass list" className={input} />
                    </label>
                  )}
                </section>
              ) : (
                <section className="space-y-2">
                  <label className="flex items-center gap-2">
                    <span className="font-medium text-slate-700 dark:text-slate-200">Max response size</span>
                    <input
                      type="number"
                      min={0}
                      value={maxMb}
                      onChange={(e) => set({ maxResponseMb: Math.max(0, Math.round(Number(e.target.value) || 0)) })}
                      aria-label="Max response size in MB"
                      className={cx(input, "w-24 text-right")}
                    />
                    MB
                  </label>
                  <p className="text-[11px] text-slate-400">
                    Bigger responses stop downloading and show an error instead of filling memory. 0 means no limit.
                  </p>
                </section>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-4 py-3 dark:border-white/[0.08]">
              {note && <span className={cx("mr-auto text-[11px]", note.ok ? "text-emerald-500" : "text-rose-500")}>{note.text}</span>}
              <Button variant="ghost" onClick={onClose}>
                Close
              </Button>
              {tab === "general" ? (
                <span className="mr-auto text-[11px] text-slate-400">Changes here apply right away.</span>
              ) : (
                <Button variant="primary" onClick={save} disabled={busy || !loaded}>
                  Save
                </Button>
              )}
            </div>
          </div>
        </Panel>
      </div>
    </BodyPortal>
  );
}
