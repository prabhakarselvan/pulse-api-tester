import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Command, Folder, Layers, Play, Search, Zap } from "lucide-react";
import { useStore, type RequestMode } from "../store";

const NEW_KINDS: [RequestMode, string, "graphql"?][] = [
  ["http", "HTTP request"],
  ["http", "GraphQL request", "graphql"],
  ["grpc", "gRPC request"],
  ["ws", "WebSocket request"],
  ["socketio", "Socket.IO request"],
  ["sse", "Server-Sent Events request"],
  ["mqtt", "MQTT request"],
  ["mcp", "MCP connection"],
];
import type { CollectionItem, HttpRequest } from "../lib/types";
import { searchWorkspace, type ContentHit } from "../lib/workspaceSearch";
import { methodColor, requestTag } from "../lib/format";
import { cx } from "./ui";
import { ImportModal } from "./CollectionsPanel";
import { EnvManagerModal } from "./EnvManager";

/** UI that lives in other components opens through these window events. */
export const PALETTE_EVENTS = {
  openShortcuts: "pulse:open-shortcuts",
  openPalette: "pulse:open-palette",
} as const;

/** Title-bar search button that opens the palette. */
export function PaletteButton() {
  return (
    <button
      onClick={() => window.dispatchEvent(new CustomEvent(PALETTE_EVENTS.openPalette))}
      title="Search requests, environments and actions"
      className="no-drag hidden items-center gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-400 transition hover:border-slate-300 hover:text-slate-600 sm:flex dark:border-white/10 dark:bg-white/[0.03] dark:hover:text-slate-200"
    >
      <Search size={12} />
      <span>Search</span>
      <kbd className="font-mono text-[10px]">{MOD}K</kbd>
    </button>
  );
}

const MOD = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || "") ? "⌘" : "Ctrl+";

interface Entry {
  id: string;
  group: "Actions" | "Requests" | "Environments" | "Run" | "Found in";
  label: string;
  detail?: string;
  /** Content matches: the text around the match, highlighted. */
  snippet?: { field: string; before: string; match: string; after: string };
  method?: string;
  keys?: string;
  run: () => void;
}

function collectionRequests(items: CollectionItem[], path: string, out: { item: CollectionItem; path: string }[] = []) {
  for (const it of items) {
    if (it.kind === "request" && it.request) out.push({ item: it, path });
    if (it.children?.length) collectionRequests(it.children, `${path} / ${it.name}`, out);
  }
  return out;
}

/** Every query word must appear; earlier and word-start matches rank higher. */
function score(e: Entry, words: string[]): number | null {
  if (!words.length) return 0;
  const hay = `${e.label} ${e.detail ?? ""}`.toLowerCase();
  let total = 0;
  for (const w of words) {
    const i = hay.indexOf(w);
    if (i < 0) return null;
    total += i === 0 ? 0 : /[\s/·_.-]/.test(hay[i - 1]) ? 1 : 3;
    if (!e.label.toLowerCase().includes(w)) total += 2; // matched only the detail
  }
  return total;
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const [modal, setModal] = useState<null | "import" | "envs">(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
        setQ("");
        setSel(0);
      }
    };
    const openIt = () => {
      setOpen(true);
      setQ("");
      setSel(0);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(PALETTE_EVENTS.openPalette, openIt);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(PALETTE_EVENTS.openPalette, openIt);
    };
  }, []);

  // Built from a snapshot when the palette opens (no whole-store subscription).
  const entries = useMemo<Entry[]>(() => {
    if (!open) return [];
    const st = useStore.getState();
    const fire = (name: string) => () => window.dispatchEvent(new CustomEvent(name));
    const out: Entry[] = [
      { id: "a:new", group: "Actions", label: "New request tab", keys: `${MOD}T`, run: st.newTab },
      // One entry per kind of request, like Postman's New menu.
      ...NEW_KINDS.map(([mode, label, extra]): Entry => ({
        id: `a:new-${label}`,
        group: "Actions",
        label: `New ${label}`,
        run: () => {
          st.newTab();
          const s = useStore.getState();
          s.setRequestMode(mode);
          if (extra === "graphql") {
            s.patch({ method: "POST", body: { ...s.request.body, mode: "graphql" } });
            s.setBuilderTab("body");
          }
        },
      })),
      // The same as ⌘↵: send, invoke or connect, depending on the request.
      {
        id: "a:send",
        group: "Actions",
        label: st.requestMode === "http" ? "Send request" : st.requestMode === "grpc" ? "Invoke the gRPC method" : "Connect / disconnect",
        keys: `${MOD}↵`,
        run: () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, ctrlKey: !/Mac/.test(navigator.platform) })),
      },
      { id: "a:reopen", group: "Actions", label: "Reopen closed tab", keys: `${MOD}⇧T`, run: st.reopenClosedTab },
      { id: "a:console", group: "Actions", label: "Toggle console", keys: `${MOD}⌥C`, run: () => st.setConsoleOpen(!st.consoleOpen) },
      { id: "a:theme", group: "Actions", label: `Switch to ${st.theme === "dark" ? "light" : "dark"} theme`, run: st.toggleTheme },
      { id: "a:layout", group: "Actions", label: "Toggle response position (right / bottom)", run: st.toggleLayout },
      { id: "a:import", group: "Actions", label: "Import (Postman, Insomnia, OpenAPI, HAR, WSDL, cURL)…", run: () => setModal("import") },
      { id: "a:envs", group: "Actions", label: "Environments & globals…", run: () => setModal("envs") },
      { id: "a:keys", group: "Actions", label: "Keyboard shortcuts", keys: `${MOD}/`, run: fire(PALETTE_EVENTS.openShortcuts) },
      { id: "a:settings", group: "Actions", label: "Settings (certificates, proxy, limits)…", run: fire("pulse:open-settings") },
      {
        id: "a:trash",
        group: "Actions",
        label: "Trash — restore deleted items…",
        // The Trash lives in the Collections sidebar; show it, then open.
        run: () => {
          st.setSidebarTab("collections");
          setTimeout(fire("pulse:open-trash"), 60);
        },
      },
    ];
    for (const s of st.saved) {
      out.push({
        id: `s:${s.id}`,
        group: "Requests",
        label: s.name,
        detail: `Saved · ${s.request.url}`,
        method: requestTag(s.request),
        run: () => st.loadSaved(s),
      });
    }
    for (const c of st.collections) {
      for (const { item, path } of collectionRequests(c.items, c.name)) {
        out.push({
          id: `c:${item.id}`,
          group: "Requests",
          label: item.name,
          detail: `${path} · ${(item.request as HttpRequest).url}`,
          method: requestTag(item.request),
          run: () =>
            st.loadCollectionRequest(
              { collectionId: c.id, itemId: item.id, itemName: item.name, collectionName: c.name },
              item.request!,
            ),
        });
      }
      out.push({ id: `r:${c.id}`, group: "Run", label: `Run “${c.name}”`, detail: "Collection runner", run: () => void st.runCollection(c.id) });
    }
    out.push({ id: "e:none", group: "Environments", label: "No environment", run: () => st.setActiveEnvId(null) });
    for (const e of st.envs) {
      out.push({ id: `e:${e.id}`, group: "Environments", label: `Use “${e.name}”`, detail: `${e.variables.length} variables`, run: () => st.setActiveEnvId(e.id) });
    }
    return out;
  }, [open]);

  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const results = useMemo(() => {
    const ranked = entries
      .map((e, i) => ({ e, s: score(e, words), i }))
      .filter((x) => x.s !== null) as { e: Entry; s: number; i: number }[];
    if (words.length) ranked.sort((a, b) => a.s - b.s || a.i - b.i);
    // Without a query, keep it short: actions first, then a few requests.
    const list = ranked.map((x) => x.e);
    if (!words.length) return [...list.filter((e) => e.group === "Actions"), ...list.filter((e) => e.group !== "Actions").slice(0, 12)];
    // Then text found inside requests and variables.
    const st = useStore.getState();
    const found: Entry[] = searchWorkspace(q, { collections: st.collections, envs: st.envs, globals: st.globals, saved: st.saved }, 30).map((h, k) => ({
      id: `f:${k}:${h.itemId ?? h.savedId ?? h.envId ?? h.path}:${h.field}`,
      group: "Found in",
      label: h.name,
      method: h.kind === "request" || h.kind === "saved" ? h.method : undefined,
      snippet: { field: `${h.path} · ${h.field}`, ...h.snippet },
      run: () => openHit(h),
    }));
    return [...list.slice(0, 40), ...found];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, q]);

  /** Open what a content match points at, on the tab that shows the field. */
  const openHit = (h: ContentHit) => {
    const st = useStore.getState();
    const tab = ({ Params: "params", Headers: "headers", Body: "body", "Pre-request script": "scripts", "Post-response script": "scripts", Docs: "docs" } as const)[h.field as "Params"];
    if (h.kind === "request") {
      const c = st.collections.find((x) => x.id === h.collectionId);
      const find = (items: CollectionItem[]): CollectionItem | undefined => {
        for (const it of items) {
          if (it.id === h.itemId) return it;
          const sub = it.children?.length ? find(it.children) : undefined;
          if (sub) return sub;
        }
        return undefined;
      };
      const item = c ? find(c.items) : undefined;
      if (!c || !item?.request) return;
      st.loadCollectionRequest({ collectionId: c.id, itemId: item.id, itemName: item.name, collectionName: c.name }, item.request);
    } else if (h.kind === "saved") {
      const s = st.saved.find((x) => x.id === h.savedId);
      if (!s) return;
      st.loadSaved(s);
    } else if (h.kind === "collection") {
      st.setSidebarTab("collections");
      return;
    } else {
      setModal("envs");
      return;
    }
    if (tab) st.setBuilderTab(tab);
  };

  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const modals = (
    <>
      {modal === "import" && <ImportModal onClose={() => setModal(null)} />}
      {modal === "envs" && <EnvManagerModal onClose={() => setModal(null)} />}
    </>
  );
  if (!open) return modals;
  const choose = (e: Entry | undefined) => {
    if (!e) return;
    setOpen(false);
    e.run();
  };
  const icon = (g: Entry["group"]) =>
    g === "Actions" ? <Zap size={13} /> : g === "Environments" || g === "Found in" ? <Layers size={13} /> : g === "Run" ? <Play size={13} /> : <Folder size={13} />;

  return createPortal(
    <>
    {modals}
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-black/30 pt-[12vh] backdrop-blur-sm" onClick={() => setOpen(false)}>
      <div
        role="dialog"
        aria-label="Command palette"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[60vh] w-[36rem] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl dark:border-white/10 dark:bg-[#141922]"
      >
        <label className="flex items-center gap-2 border-b border-slate-100 px-3 py-2.5 dark:border-white/[0.06]">
          <Search size={15} className="text-slate-400" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSel((s) => Math.min(s + 1, results.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSel((s) => Math.max(s - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                choose(results[sel]);
              } else if (e.key === "Escape") {
                setOpen(false);
              }
            }}
            placeholder="Search requests, environments and actions — or text inside them…"
            aria-label="Search commands"
            className="w-full bg-transparent text-sm text-slate-800 outline-none placeholder:text-slate-400 dark:text-slate-100"
          />
          <kbd className="rounded border border-slate-200 px-1 text-[10px] text-slate-400 dark:border-white/10">esc</kbd>
        </label>
        <div ref={listRef} className="min-h-0 flex-1 overflow-auto py-1" role="listbox">
          {results.length === 0 && <div className="px-4 py-6 text-center text-xs text-slate-400">Nothing matches “{q}”.</div>}
          {results.map((e, i) => {
            const prev = results[i - 1];
            return (
              <div key={e.id}>
                {(!prev || prev.group !== e.group) && (
                  <div className="px-4 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">{e.group}</div>
                )}
                <button
                  data-idx={i}
                  role="option"
                  aria-selected={i === sel}
                  onMouseMove={() => setSel(i)}
                  onClick={() => choose(e)}
                  className={cx(
                    "flex w-full items-center gap-2.5 px-4 py-1.5 text-left text-xs",
                    i === sel ? "bg-indigo-500/10 text-indigo-700 dark:text-indigo-200" : "text-slate-700 dark:text-slate-200",
                  )}
                >
                  {e.method ? (
                    <span className={cx("w-12 shrink-0 font-mono text-[10px] font-bold", methodColor(e.method))}>{e.method}</span>
                  ) : (
                    <span className="flex w-12 shrink-0 justify-center text-slate-400">{icon(e.group)}</span>
                  )}
                  <span className="min-w-0 shrink-0 truncate font-medium">{e.label}</span>
                  {e.detail && <span className="min-w-0 flex-1 truncate text-[11px] text-slate-400">{e.detail}</span>}
                  {e.snippet && (
                    <span className="min-w-0 flex-1 truncate text-[11px] text-slate-400" title={`${e.snippet.field}: ${e.snippet.before}${e.snippet.match}${e.snippet.after}`}>
                      <span className="text-slate-500 dark:text-slate-300">{e.snippet.field}</span> · <span className="font-mono">{e.snippet.before}</span>
                      <mark className="rounded bg-amber-300/50 px-0.5 font-mono text-inherit dark:bg-amber-400/30">{e.snippet.match}</mark>
                      <span className="font-mono">{e.snippet.after}</span>
                    </span>
                  )}
                  {e.keys && <kbd className="ml-auto shrink-0 font-mono text-[10px] text-slate-400">{e.keys}</kbd>}
                </button>
              </div>
            );
          })}
        </div>
        <div className="flex items-center gap-1 border-t border-slate-100 px-3 py-1.5 text-[10px] text-slate-400 dark:border-white/[0.06]">
          <Command size={10} /> K to open · ↑↓ to move · ↵ to run
        </div>
      </div>
    </div>
    </>,
    document.body,
  );
}
