import { useEffect, useState } from "react";
import { Keyboard, X } from "lucide-react";
import { BodyPortal, IconButton, Panel } from "./ui";

const MOD =
  typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || "") ? "⌘" : "Ctrl";

const SHORTCUTS: [string, string][] = [
  ["Send request · invoke gRPC · connect (WebSocket, MQTT…)", `${MOD} ↵`],
  ["Send the next message on an open gRPC stream", `${MOD} ↵`],
  ["Save request", `${MOD} S`],
  ["Find (and replace, in editors)", `${MOD} F`],
  ["New tab", `${MOD} T`],
  ["Close tab", `${MOD} W`],
  ["Reopen closed tab", `${MOD} ⇧ T`],
  ["Switch to tab 1–9", `${MOD} 1–9`],
  ["Console", `${MOD} ${MOD === "⌘" ? "⌥" : "Alt"} C`],
  ["Variable autocomplete", "type {{"],
  ["Command palette (search everything)", `${MOD} K`],
  ["This help", `${MOD} /`],
];

/** Title-bar "?" button + a small modal listing every shortcut. Also opens on
 *  Cmd/Ctrl-/ so the shortcuts are discoverable instead of hidden. */
export function ShortcutsHelp() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "/") {
        e.preventDefault();
        setOpen((o) => !o);
      } else if (e.key === "Escape") {
        setOpen(false);
      }
    };
    const openIt = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pulse:open-shortcuts", openIt);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pulse:open-shortcuts", openIt);
    };
  }, []);

  return (
    <>
      <IconButton
        onClick={() => setOpen(true)}
        title={`Keyboard shortcuts (${MOD} /)`}
        aria-label="Keyboard shortcuts"
      >
        <Keyboard size={15} />
      </IconButton>
      {open && (
        <BodyPortal>
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm"
          onClick={() => setOpen(false)}
        >
          <div onClick={(e) => e.stopPropagation()}>
            <Panel className="w-80 max-w-[90vw] p-4 shadow-2xl">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                  Keyboard shortcuts
                </h2>
                <IconButton onClick={() => setOpen(false)} aria-label="Close">
                  <X size={14} />
                </IconButton>
              </div>
              <ul className="space-y-1.5">
                {SHORTCUTS.map(([label, keys]) => (
                  <li key={label} className="flex items-center justify-between gap-4 text-xs">
                    <span className="text-slate-600 dark:text-slate-300">{label}</span>
                    <kbd className="shrink-0 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] text-slate-500 dark:border-white/10 dark:bg-white/[0.04] dark:text-slate-400">
                      {keys}
                    </kbd>
                  </li>
                ))}
              </ul>
            </Panel>
          </div>
        </div>
        </BodyPortal>
      )}
    </>
  );
}
