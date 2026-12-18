import { useState } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound, Trash2 } from "lucide-react";
import { useStore } from "../store";
import { vaultGet } from "../lib/api";
import { Button, IconButton, cx } from "./ui";

/** Vault secrets: names listed, values in the Keychain, used as {{vault:name}}. */
export function VaultEditor() {
  const names = useStore((s) => s.vaultNames);
  const storage = useStore((s) => s.vaultStorage);
  const save = useStore((s) => s.setVaultSecret);
  const remove = useStore((s) => s.deleteVaultSecret);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [shown, setShown] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null);
  const flash = (text: string, ok = true) => {
    setNote({ text, ok });
    setTimeout(() => setNote(null), 4000);
  };
  const add = async () => {
    const n = name.trim();
    if (!n) return;
    try {
      await save(n, value);
      flash(names.includes(n) ? `Updated ${n}.` : `Saved ${n} — use it as {{vault:${n}}}.`);
      setName("");
      setValue("");
      setShown((s) => {
        const { [n]: _, ...rest } = s;
        return rest;
      });
    } catch (e) {
      flash(e instanceof Error ? e.message : String(e), false);
    }
  };
  const input =
    "no-drag rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-xs text-slate-800 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100";
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center gap-2">
        <KeyRound size={14} className="text-indigo-400" />
        <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">Vault</span>
      </div>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Secrets you reference as <code className="rounded bg-slate-100 px-1 dark:bg-white/[0.06]">{"{{vault:name}}"}</code> in any request. Values are kept in
        your {storage || "macOS Keychain"} — never in Pulse's database, history or exports — so sharing a collection never shares them.
        {storage === "macOS Keychain" && " After an update, macOS may ask whether Pulse can read them — choose Always Allow."}
      </p>
      <div className="flex gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="name (e.g. stripe_key)" aria-label="Secret name" className={cx(input, "w-40")} />
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void add()}
          type="password"
          placeholder="value"
          aria-label="Secret value"
          autoComplete="off"
          className={cx(input, "min-w-0 flex-1")}
        />
        <Button variant="primary" onClick={() => void add()} disabled={!name.trim()} className="px-3 py-1 text-xs">
          {names.includes(name.trim()) ? "Update" : "Add"}
        </Button>
      </div>
      {note && <div className={cx("text-[11px]", note.ok ? "text-emerald-600 dark:text-emerald-400" : "text-rose-500")}>{note.text}</div>}
      <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-slate-200 dark:border-white/[0.07]">
        {names.length === 0 ? (
          <div className="px-3 py-6 text-center text-[11px] text-slate-400">No secrets yet. Add an API key or token above.</div>
        ) : (
          names.map((n) => (
            <div key={n} className="group flex items-center gap-2 border-b border-slate-100 px-3 py-1.5 text-xs last:border-0 dark:border-white/[0.05]">
              <code className="w-40 shrink-0 truncate font-semibold text-slate-700 dark:text-slate-200">{n}</code>
              <span className="min-w-0 flex-1 truncate font-mono text-slate-500">{shown[n] ?? "••••••••"}</span>
              <IconButton
                onClick={async () => {
                  if (shown[n] !== undefined) {
                    setShown(({ [n]: _, ...rest }) => rest);
                    return;
                  }
                  try {
                    const v = await vaultGet(n);
                    setShown((s) => ({ ...s, [n]: v }));
                  } catch (e) {
                    flash(e instanceof Error ? e.message : String(e), false);
                  }
                }}
                title={shown[n] !== undefined ? "Hide" : "Show the value"}
                aria-label={`Show ${n}`}
              >
                {shown[n] !== undefined ? <EyeOff size={12} /> : <Eye size={12} />}
              </IconButton>
              <IconButton
                onClick={async () => {
                  await navigator.clipboard.writeText(`{{vault:${n}}}`).catch(() => {});
                  setCopied(n);
                  setTimeout(() => setCopied(null), 1000);
                }}
                title={`Copy {{vault:${n}}}`}
                aria-label={`Copy reference to ${n}`}
              >
                {copied === n ? <Check size={12} /> : <Copy size={12} />}
              </IconButton>
              <IconButton
                onClick={async () => {
                  if (armed !== n) {
                    setArmed(n);
                    setTimeout(() => setArmed((a) => (a === n ? null : a)), 3000);
                    return;
                  }
                  await remove(n).catch((e) => flash(String(e), false));
                  setArmed(null);
                }}
                title={armed === n ? "Click again to delete it from the Keychain" : "Delete"}
                aria-label={`Delete ${n}`}
                className={armed === n ? "bg-rose-500/10 text-rose-500" : undefined}
              >
                <Trash2 size={12} />
              </IconButton>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
