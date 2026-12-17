import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import type { SecretFinding } from "../lib/secrets";
import { BodyPortal, Button, Panel } from "./ui";

export interface GuardRequest {
  /** What is being exported, e.g. “Shop API”. */
  what: string;
  findings: SecretFinding[];
  /** Write the file; `redact` = without the findings. */
  exportWith: (redact: boolean) => void | Promise<void>;
}

/** Run an export, first asking what to do when it contains secrets. */
export function useSecretGuard() {
  const [req, setReq] = useState<GuardRequest | null>(null);
  const guard = (r: GuardRequest) => {
    if (r.findings.length) setReq(r);
    else void r.exportWith(false);
  };
  const element = req ? <SecretScanDialog req={req} onClose={() => setReq(null)} /> : null;
  return { guard, element };
}

const SHOWN = 60;

function SecretScanDialog({ req, onClose }: { req: GuardRequest; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  const n = req.findings.length;
  const run = (redact: boolean) => {
    onClose();
    void req.exportWith(redact);
  };
  return (
    <BodyPortal>
      <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 backdrop-blur-sm" onClick={onClose}>
        <Panel className="flex max-h-[80vh] w-[38rem] max-w-[94vw] flex-col p-0 shadow-2xl">
          <div onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Secrets found" className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-start gap-3 border-b border-slate-200 px-4 py-3 dark:border-white/[0.08]">
              <ShieldAlert size={18} className="mt-0.5 shrink-0 text-amber-500" />
              <div>
                <div className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  {req.what} contains {n} secret{n === 1 ? "" : "s"}
                </div>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  Anyone with the exported file could use these. Export without them to share safely — the values are left empty, and
                  your copy in Pulse is unchanged.
                </p>
              </div>
            </div>
            <ul className="min-h-0 flex-1 overflow-auto px-4 py-2 text-xs">
              {req.findings.slice(0, SHOWN).map((f, i) => (
                <li key={i} className="flex items-baseline gap-2 border-b border-slate-100 py-1.5 last:border-0 dark:border-white/[0.05]">
                  <span className="w-36 shrink-0 font-medium text-slate-700 dark:text-slate-200">{f.kind}</span>
                  <span className="min-w-0 flex-1 truncate text-slate-500 dark:text-slate-400" title={f.where}>
                    {f.where}
                  </span>
                  <code className="shrink-0 font-mono text-[11px] text-slate-400">{f.preview}</code>
                </li>
              ))}
              {n > SHOWN && <li className="py-1.5 text-slate-400">…and {n - SHOWN} more</li>}
            </ul>
            <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-4 py-3 dark:border-white/[0.08]">
              <Button variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button variant="ghost" className="text-rose-500" onClick={() => run(false)}>
                Include secrets
              </Button>
              <Button variant="primary" onClick={() => run(true)} autoFocus>
                Export without secrets
              </Button>
            </div>
          </div>
        </Panel>
      </div>
    </BodyPortal>
  );
}
