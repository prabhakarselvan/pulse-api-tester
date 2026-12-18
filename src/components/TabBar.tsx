import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, Plus, RotateCcw, X, XSquare } from "lucide-react";
import { tabIsDirty, useStore } from "../store";
import type { HttpRequest } from "../lib/types";
import { methodColor, requestTag } from "../lib/format";
import { Spinner, cx, type MenuItem } from "./ui";

function tabLabel(req: HttpRequest): string {
  const url = req.url.trim();
  if (!url) return "New Request";
  // Host + path exactly as typed. Parsing with new URL() would show
  // {{variables}} percent-encoded (%7B%7Bname%7D%7D).
  const rest = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const hostPath = rest.split(/[?#]/)[0].replace(/\/$/, "");
  return hostPath || url;
}

export function TabBar() {
  const tabs = useStore((s) => s.tabs);
  const activeTabId = useStore((s) => s.activeTabId);
  const activeRequest = useStore((s) => s.request); // live state of the active tab
  const activeLoading = useStore((s) => s.loading);
  const activeName = useStore((s) => s.requestName);
  const activeBaseline = useStore((s) => s.baseline);
  const armedId = useStore((s) => s.closeArmedTabId);
  const closedTabCount = useStore((s) => s.closedTabCount);
  const switchTab = useStore((s) => s.switchTab);
  const requestCloseTab = useStore((s) => s.requestCloseTab);
  const duplicateTab = useStore((s) => s.duplicateTab);
  const closeOtherTabs = useStore((s) => s.closeOtherTabs);
  const reopenClosedTab = useStore((s) => s.reopenClosedTab);
  const newTab = useStore((s) => s.newTab);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const flash = (text: string) => {
    setNote(text);
    setTimeout(() => setNote(null), 3000);
  };
  const bulkClose = (keepId: string | null) => {
    const kept = closeOtherTabs(keepId);
    if (kept) flash(`Kept ${kept} tab${kept === 1 ? "" : "s"} with unsaved changes.`);
  };
  const menuItems: MenuItem[] = menu
    ? [
        { label: "Duplicate tab", icon: <Copy size={13} />, onSelect: () => duplicateTab(menu.id) },
        { label: "Close tab", icon: <X size={13} />, onSelect: () => requestCloseTab(menu.id) },
        { label: "Close other tabs", icon: <XSquare size={13} />, onSelect: () => bulkClose(menu.id), disabled: tabs.length < 2 },
        { label: "Close all tabs", icon: <XSquare size={13} />, onSelect: () => bulkClose(null) },
        {
          label: `Reopen closed tab${closedTabCount ? "" : " (none)"}`,
          icon: <RotateCcw size={13} />,
          onSelect: reopenClosedTab,
          disabled: closedTabCount === 0,
        },
      ]
    : [];

  return (
    <div className="flex items-stretch gap-1 overflow-x-auto border-b border-slate-200 bg-slate-50 px-2 pt-1.5 dark:border-white/[0.08] dark:bg-[#0b0e14]">
      {tabs.map((t) => {
        const active = t.id === activeTabId;
        const req = active ? activeRequest : t.request;
        const loading = active ? activeLoading : t.loading;
        const name = active ? activeName : t.name;
        const dirty = tabIsDirty(name, req, active ? activeBaseline : t.baseline);
        const armed = armedId === t.id;
        const label = name && name.trim() ? name : tabLabel(req);
        return (
          <div
            key={t.id}
            onClick={() => switchTab(t.id)}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                requestCloseTab(t.id);
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ id: t.id, x: e.clientX, y: e.clientY });
            }}
            title={`${req.url || "New request"}${dirty ? " — unsaved changes" : ""}`}
            className={cx(
              "group flex min-w-[8rem] max-w-[14rem] shrink-0 cursor-pointer items-center gap-2 rounded-t-lg border-b-2 px-3 py-1.5 text-xs transition",
              active
                ? "border-indigo-500 bg-white text-slate-800 dark:bg-[#0f131c] dark:text-slate-100"
                : "border-transparent text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-white/[0.03]",
            )}
          >
            <span className={cx("shrink-0 font-mono text-[10px] font-bold", methodColor(requestTag(req)))}>
              {requestTag(req)}
            </span>
            <span className={cx("min-w-0 flex-1 truncate", dirty && "italic")}>{label}</span>
            {loading ? (
              <Spinner className="h-3 w-3 shrink-0 text-indigo-500" />
            ) : (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  requestCloseTab(t.id);
                }}
                aria-label={dirty ? "Close tab (unsaved changes)" : "Close tab"}
                title={armed ? "Unsaved changes — click again to close without saving" : dirty ? "Unsaved changes" : "Close tab"}
                className={cx(
                  "relative shrink-0 rounded p-0.5 transition",
                  armed
                    ? "bg-rose-500/15 text-rose-500"
                    : "text-slate-400 hover:bg-slate-200 hover:text-slate-700 dark:hover:bg-white/10 dark:hover:text-slate-200",
                  !armed && !dirty && "opacity-0 group-hover:opacity-100",
                )}
              >
                {/* Unsaved: a dot that becomes × on hover. */}
                {dirty && !armed ? (
                  <>
                    <span className="block h-2 w-2 rounded-full bg-amber-500 group-hover:hidden" aria-hidden />
                    <X size={12} className="hidden group-hover:block" />
                  </>
                ) : (
                  <X size={12} />
                )}
              </button>
            )}
          </div>
        );
      })}
      <button
        onClick={newTab}
        title="New tab"
        aria-label="New tab"
        className="shrink-0 self-center rounded-md px-2 py-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-white/[0.04] dark:hover:text-slate-200"
      >
        <Plus size={15} />
      </button>
      {note && <span className="self-center whitespace-nowrap px-2 text-[11px] text-amber-600 dark:text-amber-400">{note}</span>}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />}
    </div>
  );
}

/** A small right-click menu at the pointer (portaled to <body>). */
function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const left = Math.min(x, window.innerWidth - 220);
  const top = Math.min(y, window.innerHeight - items.length * 32 - 16);
  return createPortal(
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} onContextMenu={(e) => (e.preventDefault(), onClose())} />
      <div
        role="menu"
        style={{ position: "fixed", left, top }}
        className="z-50 w-52 rounded-lg border border-slate-200 bg-white p-1 shadow-xl dark:border-white/10 dark:bg-[#141922]"
      >
        {items.map((it) => (
          <button
            key={it.label}
            role="menuitem"
            disabled={it.disabled}
            onClick={() => {
              onClose();
              it.onSelect();
            }}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-slate-700 transition hover:bg-slate-100 disabled:opacity-40 disabled:hover:bg-transparent dark:text-slate-200 dark:hover:bg-white/[0.06]"
          >
            <span className="text-slate-400">{it.icon}</span>
            {it.label}
          </button>
        ))}
      </div>
    </>,
    document.body,
  );
}
