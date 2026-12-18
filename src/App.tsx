import { useEffect, useRef, useState } from "react";
import { useStore } from "./store";
import { TitleBar } from "./components/TitleBar";
import { Sidebar } from "./components/Sidebar";
import { RequestPanel } from "./components/RequestPanel";
import { ResponsePanel } from "./components/ResponsePanel";
import { RealtimePanel } from "./components/RealtimePanel";
import { McpPanel } from "./components/McpPanel";
import { GrpcPanel } from "./components/GrpcPanel";
import { RunnerModal } from "./components/RunnerModal";
import { TabBar } from "./components/TabBar";
import { ConsolePanel } from "./components/ConsolePanel";
import { CommandPalette } from "./components/CommandPalette";
import { cx } from "./components/ui";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function lsNum(key: string, fallback: number): number {
  try {
    const v = parseFloat(localStorage.getItem(key) ?? "");
    return Number.isFinite(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

export default function App() {
  const theme = useStore((s) => s.theme);
  const layout = useStore((s) => s.layout);
  const init = useStore((s) => s.init);
  const requestMode = useStore((s) => s.requestMode);
  const consoleOpen = useStore((s) => s.consoleOpen);

  const [sidebarW, setSidebarW] = useState(() => lsNum("pulse.sidebarW", 256));
  const [split, setSplit] = useState(() => lsNum("pulse.split", 44));
  const rowRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const drag = useRef<null | "sidebar" | "split">(null);
  const vertical = layout === "vertical";

  useEffect(() => {
    init();
  }, [init]);

  // Poll endpoint monitors while the app is open.
  useEffect(() => {
    const tick = () => useStore.getState().tickMonitors();
    const id = setInterval(tick, 15_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const s = useStore.getState();
      if (e.key === "Enter") {
        e.preventDefault();
        if (s.requestMode === "http") {
          s.send();
        } else if (s.requestMode === "grpc") {
          const g = s.grpc.ownerTabId === s.activeTabId ? s.grpc : null;
          // While a client/bidi stream is open, ⌘↵ sends the next message.
          if (g?.status === "streaming" && !g.halfClosed) void s.grpcSend();
          else if (g?.status !== "calling" && g?.status !== "streaming") void s.grpcInvoke();
        } else if (s.requestMode === "mcp") {
          const live = s.mcp.ownerTabId === s.activeTabId && (s.mcp.status === "open" || s.mcp.status === "connecting");
          if (live) void s.mcpDisconnect();
          else window.dispatchEvent(new CustomEvent("pulse:mcp-connect"));
        } else {
          const owned = s.rt.ownerTabId === s.activeTabId;
          const live = owned && (s.rt.status === "open" || s.rt.status === "connecting");
          if (live) s.rtDisconnect();
          else s.rtConnect();
        }
        return;
      }
      // ⌘⌥C toggles the console (match the physical key: ⌥ changes e.key).
      if (e.altKey && e.code === "KeyC") {
        e.preventDefault();
        s.setConsoleOpen(!s.consoleOpen);
        return;
      }
      const k = e.key.toLowerCase();
      if (k === "t" && e.shiftKey) {
        e.preventDefault();
        s.reopenClosedTab();
        return;
      }
      if (k === "t") {
        e.preventDefault();
        s.newTab();
        return;
      }
      if (k === "w") {
        e.preventDefault();
        // A tab with unsaved changes asks for a second ⌘W.
        s.requestCloseTab(s.activeTabId);
        return;
      }
      if (e.key >= "1" && e.key <= "9") {
        const idx = parseInt(e.key, 10) - 1;
        if (s.tabs[idx]) {
          e.preventDefault();
          s.switchTab(s.tabs[idx].id);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    localStorage.setItem("pulse.sidebarW", String(Math.round(sidebarW)));
  }, [sidebarW]);
  useEffect(() => {
    localStorage.setItem("pulse.split", String(Math.round(split)));
  }, [split]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (drag.current === "sidebar" && rowRef.current) {
        const rect = rowRef.current.getBoundingClientRect();
        setSidebarW(clamp(e.clientX - rect.left, 190, 520));
      } else if (drag.current === "split" && mainRef.current) {
        const rect = mainRef.current.getBoundingClientRect();
        const pct = vertical
          ? ((e.clientY - rect.top) / rect.height) * 100
          : ((e.clientX - rect.left) / rect.width) * 100;
        setSplit(clamp(pct, 20, 80));
      }
    };
    const onUp = () => {
      drag.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [vertical]);

  const startDrag = (which: "sidebar" | "split") => (e: React.MouseEvent) => {
    e.preventDefault();
    drag.current = which;
    document.body.style.cursor =
      which === "sidebar" ? "col-resize" : vertical ? "row-resize" : "col-resize";
    document.body.style.userSelect = "none";
  };

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-slate-50 text-slate-900 dark:bg-[#0b0e14] dark:text-slate-100">
      <TitleBar />
      <div ref={rowRef} className="flex min-h-0 flex-1">
        {/* Resizable sidebar */}
        <div style={{ width: sidebarW }} className="h-full shrink-0">
          <Sidebar />
        </div>
        <div
          onMouseDown={startDrag("sidebar")}
          className="w-1 shrink-0 cursor-col-resize bg-transparent transition hover:bg-indigo-400/40"
        />

        {/* Main column: tab bar + request/response */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <TabBar />
          <div
            ref={mainRef}
            className={cx("flex min-h-0 min-w-0 flex-1", vertical ? "flex-col" : "flex-row")}
          >
          <div
            style={{ flexBasis: `${split}%` }}
            className={cx(
              "min-h-0 min-w-0 shrink-0 grow-0 overflow-hidden border-slate-200 dark:border-white/[0.08]",
              vertical ? "border-b" : "border-r",
            )}
          >
            <RequestPanel />
          </div>
          <div
            onMouseDown={startDrag("split")}
            className={cx(
              "shrink-0 bg-transparent transition hover:bg-indigo-400/40",
              vertical ? "h-1 cursor-row-resize" : "w-1 cursor-col-resize",
            )}
          />
          <div className="min-h-0 min-w-0 flex-1">
            {requestMode === "http" ? <ResponsePanel /> : requestMode === "mcp" ? <McpPanel /> : requestMode === "grpc" ? <GrpcPanel /> : <RealtimePanel />}
          </div>
          </div>
          {consoleOpen && <ConsolePanel />}
        </div>
      </div>
      <RunnerModal />
      <CommandPalette />
    </div>
  );
}
