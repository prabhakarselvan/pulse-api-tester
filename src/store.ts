import { create } from "zustand";
import * as api from "./lib/api";
import type {
  Auth,
  Collection,
  CollectionItem,
  HistoryEntry,
  HttpRequest,
  HttpResponse,
  KeyValue,
  NetworkInfo,
  SavedEnvironment,
  SavedRequest,
  Timings,
} from "./lib/types";
import type { StreamEvent } from "./lib/api";
import { defaultRequest } from "./lib/samples";
import { parsePostman } from "./lib/postman";
import { parseOpenApi } from "./lib/openapi";
import { resolveRequestAuth } from "./lib/authResolve";
import {
  runScript,
  type CookieJarOp,
  type JarCookie,
  type LogLine,
  type SandboxExecution,
  type SandboxInfo,
  type SandboxScopes,
  type TestResult,
} from "./lib/scripting";
import { normalizeUrlParams } from "./lib/urlParams";

/** URLs typed without a scheme are sent as https:// (matches build_url in client.rs). */
const withScheme = (url: string) => (url.includes("://") ? url.trim() : `https://${url.trim()}`);

/** One line in the session console: a request that went out, or a script log. */
export interface ConsoleEntry {
  id: number;
  at: number;
  kind: "request" | "log";
  /** log/info/warn/error for logs; "error" for a failed request. */
  level: string;
  /** Log text, or the request line ("GET https://…"). */
  text: string;
  /** Where it came from, e.g. "Collection · pre-request" or "Login · tests". */
  source?: string;
  status?: number;
  timeMs?: number;
  /** Raw request (wire text) and response head/body, truncated. */
  rawRequest?: string;
  rawResponse?: string;
}

/** What a visualizer script produced for the last response. */
export interface VisualizerOutput {
  template: string;
  data: unknown;
}

export type SidebarTab = "history" | "saved" | "collections" | "monitors";

export interface ImportSummary {
  collections: number;
  requests: number;
  environments: number;
  /** Global variables added or updated from a Postman globals file. */
  globals?: number;
}
export type BuilderTab =
  | "params"
  | "headers"
  | "auth"
  | "body"
  | "scripts"
  | "network"
  | "docs";
export type ResponseTab =
  | "body"
  | "headers"
  | "cookies"
  | "network"
  | "flow"
  | "wire"
  | "diff"
  | "security"
  | "profile"
  | "tests"
  | "visualize";
export type BodyView = "pretty" | "raw" | "preview" | "tree";

/** Protocol the request builder is driving. */
export type RequestMode = "http" | "ws" | "sse";

export type RtStatus = "idle" | "connecting" | "open" | "closed" | "error";

export interface RtMessage {
  id: number;
  direction: "sent" | "received" | "info" | "error" | "system";
  text: string;
  bytes?: number;
  binary?: boolean;
  at: number;
}

/** State of the single active realtime (WebSocket/SSE) connection. */
export interface RealtimeState {
  status: RtStatus;
  protocol: string;
  connId: string | null;
  messages: RtMessage[];
  open: { timings: Timings; network: NetworkInfo; status: number | null } | null;
  error: string | null;
  /** The tab that owns this (single) connection — other tabs must not control it. */
  ownerTabId: string | null;
}

export interface ProfileState {
  running: boolean;
  done: number;
  total: number;
  results: Timings[];
  concurrency: number;
  /** Wall-clock elapsed for the run so far, ms. */
  durationMs: number;
  /** HTTP status of each successful run. */
  statuses: number[];
  /** Count of runs that errored (no response). */
  errors: number;
}
export type Theme = "dark" | "light";
export type Layout = "horizontal" | "vertical";

/** One request's outcome within a collection run. */
export interface RunnerResult {
  id: string;
  name: string;
  method: string;
  status?: number;
  ok: boolean;
  timeMs: number;
  testsPassed: number;
  testsFailed: number;
  error?: string;
}

/** State of an in-progress / completed collection run. */
export interface RunnerState {
  collectionName: string;
  running: boolean;
  total: number;
  done: number;
  results: RunnerResult[];
}

/** A monitored endpoint, polled while the app is open. */
export interface Monitor {
  id: string;
  url: string;
  intervalSec: number;
}

export interface MonitorResult {
  ok: boolean;
  status?: number;
  latencyMs: number;
  certExpiryDays?: number;
  checkedAt: number;
  error?: string;
  history: number[];
}

/** Where a loaded request came from, so Save can update it in place. */
export interface CollectionSource {
  collectionId: string;
  itemId: string;
  itemName: string;
  collectionName: string;
}

/** One workspace tab: an independent request + its result and UI state. */
export interface Tab {
  id: string;
  name: string;
  request: HttpRequest;
  response: HttpResponse | null;
  error: string | null;
  loading: boolean;
  activeId: string | null;
  builderTab: BuilderTab;
  responseTab: ResponseTab;
  bodyView: BodyView;
  requestMode: RequestMode;
  /** Set when the request was opened from a collection item (enables in-place Save). */
  collectionSource: CollectionSource | null;
  /** Pinned A/B diff baseline — per tab, so one tab's baseline can't leak into another. */
  diffBaseline: HttpResponse | null;
  profile: ProfileState | null;
  testResults: TestResult[];
  scriptLogs: LogLine[];
  visualizer: VisualizerOutput | null;
}

/** Tiny localStorage helper (persists simple UI prefs). */
const LS = {
  get(k: string, fallback: string): string {
    try {
      return localStorage.getItem(k) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(k: string, v: string): void {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* ignore */
    }
  },
};

interface State {
  // Theme + layout
  theme: Theme;
  toggleTheme: () => void;
  layout: Layout;
  toggleLayout: () => void;

  // Sidebar search.
  sidebarQuery: string;
  setSidebarQuery: (q: string) => void;

  // Scripting.
  /** Session-only environment values, used while no environment is selected. */
  scriptVars: Record<string, string>;
  testResults: TestResult[];
  scriptLogs: LogLine[];
  /** pm.visualizer.set output for the active tab's last response. */
  visualizer: VisualizerOutput | null;

  // Global variables (Postman "Globals"), independent of the environment.
  globals: KeyValue[];
  setGlobals: (vars: KeyValue[]) => Promise<void>;

  // Session console: every request sent and every script log, newest last.
  consoleEntries: ConsoleEntry[];
  consoleOpen: boolean;
  setConsoleOpen: (open: boolean) => void;
  clearConsole: () => void;

  /** Variable scopes for a request in `collectionId` (or outside any collection). */
  scopesFor: (collectionId?: string | null) => SandboxScopes;
  /** Persist what scripts changed in globals, the collection and the environment. */
  persistScopes: (before: SandboxScopes, after: SandboxScopes, collectionId?: string | null) => Promise<void>;

  // Tabs (workspace) — the flat fields below mirror the ACTIVE tab's live state.
  tabs: Tab[];
  activeTabId: string;
  newTab: () => void;
  closeTab: (id: string) => void;
  switchTab: (id: string) => void;
  updateTab: (tabId: string, partial: Partial<Omit<Tab, "id">>) => void;

  // The request being edited + its result (active tab's live state).
  requestName: string;
  request: HttpRequest;
  response: HttpResponse | null;
  error: string | null;
  loading: boolean;
  activeId: string | null; // id of the loaded saved request, if any
  collectionSource: CollectionSource | null; // origin collection item, if any

  // Collections + history.
  saved: SavedRequest[];
  history: HistoryEntry[];

  // Collections.
  collections: Collection[];

  // Environments + variables.
  envs: SavedEnvironment[];
  activeEnvId: string | null;

  // Latency profiler.
  profile: ProfileState | null;

  // Response A/B compare: a pinned baseline response to diff the current one against.
  diffBaseline: HttpResponse | null;
  pinDiffBaseline: () => void;
  clearDiffBaseline: () => void;

  // UI state.
  sidebarTab: SidebarTab;
  builderTab: BuilderTab;
  responseTab: ResponseTab;
  bodyView: BodyView;
  requestMode: RequestMode;

  // Realtime (WebSocket / SSE) — one active connection at a time.
  rt: RealtimeState;
  rtConnect: () => Promise<void>;
  rtSend: (text: string) => Promise<void>;
  rtDisconnect: () => Promise<void>;
  rtClear: () => void;
  setRequestMode: (m: RequestMode) => void;

  // Request editing.
  setRequest: (r: HttpRequest) => void;
  setRequestName: (name: string) => void;
  patch: (partial: Partial<HttpRequest>) => void;
  newRequest: () => void;

  // Networking.
  send: () => Promise<void>;

  // Persistence.
  init: () => Promise<void>;
  refreshSaved: () => Promise<void>;
  refreshHistory: () => Promise<void>;
  saveCurrent: (name: string) => Promise<void>;
  removeSaved: (id: string) => Promise<void>;
  clearHistory: () => Promise<void>;
  loadSaved: (item: SavedRequest) => void;
  loadHistory: (entry: HistoryEntry) => void;
  loadRequest: (req: HttpRequest, name?: string) => void;
  loadCollectionRequest: (source: CollectionSource, req: HttpRequest) => void;
  /** Save the current request back into its origin collection item. */
  updateCollectionRequest: () => Promise<void>;

  // Collection runner (request chaining).
  runnerState: RunnerState | null;
  runCollection: (collectionId: string) => Promise<void>;
  closeRunner: () => void;

  // Endpoint monitors.
  monitors: Monitor[];
  monitorResults: Record<string, MonitorResult>;
  addMonitor: (url: string, intervalSec?: number) => void;
  removeMonitor: (id: string) => void;
  checkMonitor: (id: string) => Promise<void>;
  tickMonitors: () => void;

  // Collections.
  refreshCollections: () => Promise<void>;
  upsertCollection: (c: Collection) => Promise<Collection>;
  removeCollection: (id: string) => Promise<void>;
  addToCollection: (collectionId: string, name: string) => Promise<void>;
  /** Copy a whole collection (fresh ids), named "<name> copy". */
  duplicateCollection: (collectionId: string) => Promise<void>;
  /** Create a folder at the collection root or inside `parentId`; returns its id. */
  addFolder: (collectionId: string, parentId: string | null, name: string) => Promise<string | null>;
  /** Save the current request as a new item in a collection (root or folder). */
  saveToCollection: (collectionId: string, parentId: string | null, name: string) => Promise<void>;
  /** Change collection-level settings (variables, scripts, docs, auth, name). */
  updateCollection: (
    collectionId: string,
    partial: Partial<Pick<Collection, "name" | "auth" | "variables" | "description" | "preRequestScript" | "postResponseScript">>,
  ) => Promise<void>;
  /** Change a folder's settings (scripts, docs, auth). */
  updateCollectionItem: (
    collectionId: string,
    itemId: string,
    partial: Partial<Pick<CollectionItem, "auth" | "description" | "preRequestScript" | "postResponseScript" | "examples">>,
  ) => Promise<void>;
  // Per-item housekeeping (rename / duplicate / delete / folder auth).
  renameCollectionItem: (collectionId: string, itemId: string, name: string) => Promise<void>;
  duplicateCollectionItem: (collectionId: string, itemId: string) => Promise<void>;
  deleteCollectionItem: (collectionId: string, itemId: string) => Promise<void>;
  setCollectionItemAuth: (collectionId: string, itemId: string, auth: Auth) => Promise<void>;
  importPostman: (jsonTexts: string[]) => Promise<ImportSummary>;
  importOpenApi: (texts: string[], urlHint?: string) => Promise<ImportSummary>;

  // Environments.
  refreshEnvs: () => Promise<void>;
  upsertEnv: (env: SavedEnvironment) => Promise<void>;
  removeEnv: (id: string) => Promise<void>;
  setActiveEnvId: (id: string | null) => Promise<void>;
  activeVars: () => Record<string, string>;

  // Profiler.
  runProfile: (n: number, concurrency?: number) => Promise<void>;
  clearProfile: () => void;

  // UI setters.
  setSidebarTab: (t: SidebarTab) => void;
  setBuilderTab: (t: BuilderTab) => void;
  setResponseTab: (t: ResponseTab) => void;
  setBodyView: (v: BodyView) => void;
}

const freshTab = (): Tab => ({
  id: crypto.randomUUID(),
  name: "",
  request: defaultRequest(),
  response: null,
  error: null,
  loading: false,
  activeId: null,
  builderTab: "params",
  responseTab: "body",
  bodyView: "pretty",
  requestMode: "http",
  collectionSource: null,
  diffBaseline: null,
  profile: null,
  testResults: [],
  scriptLogs: [],
  visualizer: null,
});

const flatFromTab = (t: Tab) => ({
  requestName: t.name,
  request: t.request,
  response: t.response,
  error: t.error,
  loading: t.loading,
  activeId: t.activeId,
  builderTab: t.builderTab,
  responseTab: t.responseTab,
  bodyView: t.bodyView,
  requestMode: t.requestMode,
  collectionSource: t.collectionSource,
  diffBaseline: t.diffBaseline,
  profile: t.profile,
  testResults: t.testResults,
  scriptLogs: t.scriptLogs,
  visualizer: t.visualizer ?? null,
});

// Realtime message helpers (module-level; no store access needed).
let rtMsgSeq = 0;
// Monotonic connection epoch: every connect/disconnect bumps it so events from a
// torn-down connection (e.g. its trailing "closed") can't clobber a newer one.
let rtEpoch = 0;
const freshRt = (): RealtimeState => ({
  status: "idle",
  protocol: "",
  connId: null,
  messages: [],
  open: null,
  error: null,
  ownerTabId: null,
});
const RT_MSG_CAP = 500;
function appendMsg(
  list: RtMessage[],
  direction: RtMessage["direction"],
  text: string,
  extra?: { bytes?: number; binary?: boolean },
): RtMessage[] {
  const msg: RtMessage = {
    id: ++rtMsgSeq,
    direction,
    text,
    at: Date.now(),
    ...extra,
  };
  const next = [...list, msg];
  return next.length > RT_MSG_CAP ? next.slice(next.length - RT_MSG_CAP) : next;
}

// Monotonic token: each collection run (or runner close) bumps it so a stale,
// still-in-flight run can't write its results into a newer run's state.
let runToken = 0;

// Monitors that are mid-check (prevents overlapping polls of the same endpoint).
const monitorInFlight = new Set<string>();
function persistMonitors(monitors: Monitor[]): void {
  try {
    localStorage.setItem("pulse.monitors", JSON.stringify(monitors));
  } catch {
    /* ignore */
  }
}

/** Enabled, keyed rows of a variable list as a map. */
export function kvMap(list: KeyValue[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of list ?? []) if (v.enabled && v.key) out[v.key] = v.value;
  return out;
}

/** Apply a script's changes to a stored variable list: changed keys update (or
 *  append) their row, removed keys drop it; untouched rows keep their place. */
function mergeKv(list: KeyValue[] | undefined, before: Record<string, string>, after: Record<string, string>): KeyValue[] {
  let rows = (list ?? []).map((v) => ({ ...v }));
  for (const k of Object.keys(after)) {
    if (after[k] === before[k]) continue;
    const i = rows.findIndex((v) => v.key === k);
    if (i >= 0) rows[i] = { ...rows[i], value: after[k], enabled: true };
    else rows.push({ enabled: true, key: k, value: after[k] });
  }
  for (const k of Object.keys(before)) if (!(k in after)) rows = rows.filter((v) => v.key !== k);
  return rows;
}

const sameMap = (a: Record<string, string>, b: Record<string, string>) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] === a[k]);
};

/** One flat map for substitution: narrowest scope wins. */
export function flattenScopes(s: SandboxScopes): Record<string, string> {
  return { ...s.globals, ...s.collection, ...s.environment, ...s.iterationData, ...s.local };
}

/** The folders from the collection root down to (not including) an item. */
function ancestorFolders(items: CollectionItem[], itemId: string): CollectionItem[] | null {
  for (const it of items) {
    if (it.id === itemId) return [];
    if (it.kind === "folder" && it.children?.length) {
      const below = ancestorFolders(it.children, itemId);
      if (below) return [it, ...below];
    }
  }
  return null;
}

interface ScriptStep {
  label: string;
  code: string;
}

/** Pre-request and test scripts in Postman order: collection, then each folder
 *  (outermost first), then the request itself. */
function scriptChain(col: Collection | undefined, itemId: string | undefined, req: HttpRequest, name: string) {
  const pre: ScriptStep[] = [];
  const post: ScriptStep[] = [];
  if (col) {
    if (col.preRequestScript?.trim()) pre.push({ label: `${col.name} · collection pre-request`, code: col.preRequestScript });
    if (col.postResponseScript?.trim()) post.push({ label: `${col.name} · collection tests`, code: col.postResponseScript });
    for (const f of itemId ? ancestorFolders(col.items, itemId) ?? [] : []) {
      if (f.preRequestScript?.trim()) pre.push({ label: `${f.name} · folder pre-request`, code: f.preRequestScript });
      if (f.postResponseScript?.trim()) post.push({ label: `${f.name} · folder tests`, code: f.postResponseScript });
    }
  }
  if (req.preRequestScript?.trim()) pre.push({ label: `${name || "Request"} · pre-request`, code: req.preRequestScript });
  if (req.postResponseScript?.trim()) post.push({ label: `${name || "Request"} · tests`, code: req.postResponseScript });
  return { pre, post };
}

const clip = (s: string | undefined, n = 64 * 1024) => (s && s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s ?? "");

/** `items` with `child` appended inside folder `parentId`, or null if absent. */
function insertInto(items: CollectionItem[], parentId: string, child: CollectionItem): CollectionItem[] | null {
  let done = false;
  const walk = (list: CollectionItem[]): CollectionItem[] =>
    list.map((it) => {
      if (!done && it.id === parentId && it.kind === "folder") {
        done = true;
        return { ...it, children: [...(it.children ?? []), child] };
      }
      return it.children?.length ? { ...it, children: walk(it.children) } : it;
    });
  const out = walk(items);
  return done ? out : null;
}

/** A copy of a stored request ready for the editor: newer optional fields
 *  defaulted, and params from older saves mirrored into the URL. */
function prepareLoaded(r: HttpRequest): HttpRequest {
  const c = structuredClone(r);
  if (!Array.isArray(c.queryParams)) c.queryParams = [];
  if (!Array.isArray(c.pathVariables)) c.pathVariables = [];
  if (typeof c.url !== "string") c.url = "";
  return normalizeUrlParams(c);
}

/** Flatten a collection tree into an ordered list of its requests. */
function flattenRequests(
  items: CollectionItem[],
): { id: string; name: string; request: HttpRequest }[] {
  const out: { id: string; name: string; request: HttpRequest }[] = [];
  const walk = (list: CollectionItem[]) => {
    for (const it of list) {
      if (it.kind === "request" && it.request) {
        out.push({ id: it.id, name: it.name, request: it.request });
      }
      if (it.children?.length) walk(it.children);
    }
  };
  walk(items);
  return out;
}

// Per-tab request tokens: bumping invalidates any in-flight send/profile for
// that tab so a stale result never lands on a reset / reloaded request.
const reqTokens = new Map<string, number>();
const bumpToken = (tabId: string): number => {
  const n = (reqTokens.get(tabId) ?? 0) + 1;
  reqTokens.set(tabId, n);
  return n;
};

export const useStore = create<State>((set, get) => {
  const snapshotActive = (): Tab => {
    const s = get();
    return {
      id: s.activeTabId,
      name: s.requestName,
      request: s.request,
      response: s.response,
      error: s.error,
      loading: s.loading,
      activeId: s.activeId,
      builderTab: s.builderTab,
      responseTab: s.responseTab,
      bodyView: s.bodyView,
      requestMode: s.requestMode,
      collectionSource: s.collectionSource,
      diffBaseline: s.diffBaseline,
      profile: s.profile,
      testResults: s.testResults,
      scriptLogs: s.scriptLogs,
      visualizer: s.visualizer,
    };
  };
  const commitActive = (): Tab[] =>
    get().tabs.map((t) => (t.id === get().activeTabId ? snapshotActive() : t));

  // Dispatch a realtime stream event into the `rt` slice.
  const handleStreamEvent = (ev: StreamEvent) => {
    switch (ev.kind) {
      case "open":
        set((s) => ({
          rt: {
            ...s.rt,
            status: "open",
            open: { timings: ev.timings, network: ev.network, status: ev.status },
            messages: appendMsg(
              s.rt.messages,
              "system",
              `Connected (${ev.protocol}${ev.status != null ? `, HTTP ${ev.status}` : ""})`,
            ),
          },
        }));
        break;
      case "message":
        set((s) => ({
          rt: {
            ...s.rt,
            messages: appendMsg(s.rt.messages, ev.direction, ev.data, {
              bytes: ev.bytes,
              binary: ev.binary,
            }),
          },
        }));
        break;
      case "info":
        set((s) => ({
          rt: { ...s.rt, messages: appendMsg(s.rt.messages, "info", ev.message) },
        }));
        break;
      case "error":
        set((s) => ({
          rt: {
            ...s.rt,
            status: "error",
            error: ev.message,
            messages: appendMsg(s.rt.messages, "error", ev.message),
          },
        }));
        break;
      case "closed":
        set((s) => ({
          rt: {
            ...s.rt,
            status: s.rt.status === "error" ? "error" : "closed",
            connId: null,
            messages: appendMsg(s.rt.messages, "system", `Closed: ${ev.reason}`),
          },
        }));
        break;
    }
  };
  const persistTabs = () => {
    try {
      const committed = commitActive();
      LS.set(
        "pulse.tabs",
        JSON.stringify({
          activeTabId: get().activeTabId,
          tabs: committed.map((t) => ({
            id: t.id,
            name: t.name,
            request: t.request,
            activeId: t.activeId,
            requestMode: t.requestMode,
            // Keep the tab linked to its collection item so Save still
            // updates that item after a restart.
            collectionSource: t.collectionSource,
          })),
        }),
      );
    } catch {
      /* ignore */
    }
  };
  // Edits (typing in the URL, headers, body, scripts…) persist shortly after
  // the user pauses, and anything still pending is flushed when the window is
  // hidden or closed — so quitting never loses a recent edit. Structural
  // changes (new/switch/close tab, load, send) still persist immediately.
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  const persistSoon = () => {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistTabs();
    }, 400);
  };
  const flushPersist = () => {
    if (!persistTimer) return;
    clearTimeout(persistTimer);
    persistTimer = null;
    persistTabs();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", flushPersist);
    window.addEventListener("beforeunload", flushPersist);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushPersist();
    });
  }
  // The request's kind, as stored with it (absent/"" = HTTP).
  const modeOf = (r: HttpRequest): RequestMode =>
    r.mode === "ws" || r.mode === "sse" ? r.mode : "http";
  // Replacing the active tab's request ends any realtime connection that tab
  // owns, so a live socket never appears to belong to a different request.
  const dropOwnedRealtime = () => {
    const { rt, activeTabId } = get();
    if (rt.connId && rt.ownerTabId === activeTabId) void get().rtDisconnect();
  };

  // --- Session console ------------------------------------------------------
  let consoleSeq = 0;
  type NewConsoleEntry = Omit<ConsoleEntry, "id" | "at">;
  const addConsole = (entries: NewConsoleEntry[]) => {
    if (!entries.length) return;
    const now = Date.now();
    const next = [...get().consoleEntries, ...entries.map((e) => ({ ...e, id: ++consoleSeq, at: now }))];
    set({ consoleEntries: next.length > 500 ? next.slice(next.length - 500) : next });
  };

  // --- One request with its whole script chain (UI send and the runner) ------
  interface ExecResult {
    response: HttpResponse | null;
    error: string | null;
    tests: TestResult[];
    logs: LogLine[];
    scriptErrors: string[];
    scopes: SandboxScopes;
    execution: SandboxExecution;
    visualizer: VisualizerOutput | null;
    skipped: boolean;
  }
  const executeWithScripts = async (
    request: HttpRequest,
    opts: {
      col?: Collection;
      itemId?: string;
      name: string;
      scopes: SandboxScopes;
      info: SandboxInfo;
      historyRequest?: HttpRequest;
    },
  ): Promise<ExecResult> => {
    let effective = structuredClone(request);
    // Collection/folder-inherited auth resolves before any script sees it.
    if (effective.auth.kind === "inherit") effective = resolveRequestAuth(effective, opts.col, opts.itemId);
    let scopes = opts.scopes;
    const tests: TestResult[] = [];
    const logs: LogLine[] = [];
    const scriptErrors: string[] = [];
    const execution: SandboxExecution = {};
    let visualizer: VisualizerOutput | null = null;
    const out: NewConsoleEntry[] = [];
    const chain = scriptChain(opts.col, opts.itemId, effective, opts.name);
    // pm.sendRequest goes through the backend (no history), with the variables
    // as they stand when the script started.
    const hostSend = (r: HttpRequest) => api.probeRequest(r, flattenScopes(scopes));
    // pm.cookies.jar() reads and edits the app's cookie jar.
    const hostJar = async (op: CookieJarOp): Promise<unknown> => {
      switch (op.action) {
        case "getAll":
          return api.cookiesForUrl(withScheme(op.url));
        case "set":
          await api.setCookie(withScheme(op.url), op.setCookie);
          return null;
        case "unset":
          await api.removeCookiesForUrl(withScheme(op.url), op.name);
          return null;
        case "clear":
          await api.removeCookiesForUrl(withScheme(op.url));
          return null;
      }
    };
    // pm.cookies: the jar's cookies for this request's URL. Only fetched when
    // the script mentions cookies at all.
    const jarCookiesFor = async (code: string, response: HttpResponse | null): Promise<JarCookie[] | undefined> => {
      if (!/\bcookies\b/.test(code)) return undefined;
      const vars = flattenScopes(scopes);
      const url = response?.finalUrl || effective.url.replace(/\{\{([^{}]+?)\}\}/g, (m, k: string) => vars[k] ?? m);
      try {
        return await api.cookiesForUrl(withScheme(url));
      } catch {
        return [];
      }
    };

    const runStep = async (step: ScriptStep, phase: "pre" | "post", response: HttpResponse | null) => {
      const cookies = await jarCookiesFor(step.code, response);
      const r = await runScript(
        { phase, code: step.code, request: effective, response, scopes, info: opts.info, cookies },
        { sendRequest: hostSend, cookieJar: hostJar },
      );
      if (phase === "pre") effective = r.request;
      scopes = r.scopes;
      tests.push(...r.tests);
      logs.push(...r.logs);
      for (const l of r.logs) out.push({ kind: "log", level: l.level, text: l.text, source: step.label });
      if (r.error) {
        scriptErrors.push(`${step.label}: ${r.error}`);
        logs.push({ level: "error", text: `${step.label}: ${r.error}` });
        out.push({ kind: "log", level: "error", text: r.error, source: step.label });
      }
      if (r.execution.skip) execution.skip = true;
      if (r.execution.nextRequest !== undefined) execution.nextRequest = r.execution.nextRequest;
      if (r.visualizer) visualizer = r.visualizer;
    };

    for (const step of chain.pre) await runStep(step, "pre", null);
    if (execution.skip) {
      out.push({ kind: "log", level: "info", text: "Skipped by pm.execution.skipRequest()", source: opts.name });
      addConsole(out);
      return { response: null, error: null, tests, logs, scriptErrors, scopes, execution, visualizer, skipped: true };
    }

    let response: HttpResponse | null = null;
    let error: string | null = null;
    const t0 = performance.now();
    try {
      response = await api.sendRequest(effective, flattenScopes(scopes), opts.historyRequest ?? request);
      out.push({
        kind: "request",
        level: response.status >= 400 ? "warn" : "log",
        text: `${effective.method} ${response.finalUrl}`,
        source: opts.name,
        status: response.status,
        timeMs: response.timings.totalMs,
        rawRequest: clip(response.rawRequest),
        rawResponse: clip(`${response.rawResponseHead}\n${response.body ?? ""}`),
      });
    } catch (e) {
      error = String(e);
      out.push({
        kind: "request",
        level: "error",
        text: `${effective.method} ${effective.url}`,
        source: opts.name,
        timeMs: performance.now() - t0,
        rawResponse: error,
      });
    }
    if (response) for (const step of chain.post) await runStep(step, "post", response);
    addConsole(out);
    return { response, error, tests, logs, scriptErrors, scopes, execution, visualizer, skipped: false };
  };

  const first = freshTab();

  return {
  theme: LS.get("pulse.theme", "dark") as Theme,
  toggleTheme: () => {
    const next = get().theme === "dark" ? "light" : "dark";
    set({ theme: next });
    LS.set("pulse.theme", next);
  },
  layout: LS.get("pulse.layout", "horizontal") as Layout,
  toggleLayout: () => {
    const next = get().layout === "horizontal" ? "vertical" : "horizontal";
    set({ layout: next });
    LS.set("pulse.layout", next);
  },

  sidebarQuery: "",
  setSidebarQuery: (q) => set({ sidebarQuery: q }),

  scriptVars: {},

  ...flatFromTab(first),
  tabs: [first],
  activeTabId: first.id,

  saved: [],
  history: [],
  collections: [],
  envs: [],
  activeEnvId: null,

  diffBaseline: null,
  pinDiffBaseline: () => set({ diffBaseline: get().response }),
  clearDiffBaseline: () => set({ diffBaseline: null }),

  monitors: [],
  monitorResults: {},
  addMonitor: (url, intervalSec = 60) => {
    const u = url.trim();
    if (!u) return;
    const m: Monitor = { id: crypto.randomUUID(), url: u, intervalSec };
    const monitors = [...get().monitors, m];
    set({ monitors });
    persistMonitors(monitors);
    get().checkMonitor(m.id);
  },
  removeMonitor: (id) => {
    const monitors = get().monitors.filter((m) => m.id !== id);
    const monitorResults = { ...get().monitorResults };
    delete monitorResults[id];
    set({ monitors, monitorResults });
    persistMonitors(monitors);
  },
  checkMonitor: async (id) => {
    const m = get().monitors.find((x) => x.id === id);
    if (!m || monitorInFlight.has(id)) return;
    monitorInFlight.add(id);
    const req: HttpRequest = { ...defaultRequest(), method: "GET", url: m.url };
    try {
      const res = await api.probeRequest(req, get().activeVars());
      const leaf = res.network.tls?.certificates?.[0];
      const certExpiryDays =
        leaf?.notAfterTs != null
          ? Math.floor((leaf.notAfterTs * 1000 - Date.now()) / 86_400_000)
          : undefined;
      // The monitor may have been removed while this check was in flight.
      if (!get().monitors.some((x) => x.id === id)) return;
      const prev = get().monitorResults[id];
      const history = [...(prev?.history ?? []), res.timings.totalMs].slice(-30);
      set((s) => ({
        monitorResults: {
          ...s.monitorResults,
          [id]: {
            ok: res.status < 400,
            status: res.status,
            latencyMs: res.timings.totalMs,
            certExpiryDays,
            checkedAt: Date.now(),
            history,
          },
        },
      }));
    } catch (e) {
      if (!get().monitors.some((x) => x.id === id)) return;
      const prev = get().monitorResults[id];
      set((s) => ({
        monitorResults: {
          ...s.monitorResults,
          [id]: {
            ok: false,
            latencyMs: 0,
            checkedAt: Date.now(),
            error: String(e),
            history: prev?.history ?? [],
          },
        },
      }));
    } finally {
      monitorInFlight.delete(id);
    }
  },
  tickMonitors: () => {
    const now = Date.now();
    for (const m of get().monitors) {
      const r = get().monitorResults[m.id];
      if (!r || now - r.checkedAt >= m.intervalSec * 1000) {
        get().checkMonitor(m.id);
      }
    }
  },

  runnerState: null,
  closeRunner: () => {
    runToken++; // stop any in-flight run from writing further
    set({ runnerState: null });
  },
  runCollection: async (collectionId) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return;
    const myToken = ++runToken; // supersede any run already in progress
    const flat = flattenRequests(col.items);
    if (!flat.length) {
      set({ runnerState: { collectionName: col.name, running: false, total: 0, done: 0, results: [] } });
      return;
    }
    set({
      runnerState: { collectionName: col.name, running: true, total: flat.length, done: 0, results: [] },
    });

    // Variables are threaded in memory through the run (scripts can set them
    // for later requests); saved environments, globals and collection
    // variables are not changed by a run.
    let scopes = get().scopesFor(col.id);
    const env = get().envs.find((e) => e.id === get().activeEnvId);
    const results: RunnerResult[] = [];
    let i = 0;
    let steps = 0;

    while (i < flat.length) {
      // pm.execution.setNextRequest can loop; stop a runaway run.
      if (++steps > flat.length * 20) {
        results.push({
          id: `stop#${results.length}`,
          name: "Run stopped",
          method: "",
          ok: false,
          timeMs: 0,
          testsPassed: 0,
          testsFailed: 0,
          error: "Stopped after too many setNextRequest jumps — check for a loop.",
        });
        break;
      }
      const item = flat[i];
      let next = i + 1;
      let status: number | undefined;
      let ok = false;
      let error: string | undefined;
      let testsPassed = 0;
      let testsFailed = 0;
      const t0 = performance.now();
      try {
        const r = await executeWithScripts(item.request, {
          col,
          itemId: item.id,
          name: item.name,
          scopes: { ...scopes, local: {} },
          info: {
            requestName: item.name,
            requestId: item.id,
            iteration: 0,
            iterationCount: 1,
            environmentName: env?.name,
            collectionName: col.name,
          },
          historyRequest: item.request,
        });
        scopes = { ...r.scopes, local: {} };
        testsPassed = r.tests.filter((t) => t.passed && !t.skipped).length;
        testsFailed = r.tests.filter((t) => !t.passed).length;
        if (r.skipped) {
          ok = true;
          error = "Skipped by a pre-request script";
        } else if (r.response) {
          status = r.response.status;
          ok = r.response.status < 400 && testsFailed === 0;
        } else {
          error = r.error ?? "No response";
        }
        if (r.scriptErrors.length) {
          ok = false;
          error = error ?? r.scriptErrors[0];
        }
        const nr = r.execution.nextRequest;
        if (nr === null) next = flat.length; // setNextRequest(null) ends the run
        else if (nr !== undefined) {
          const k = flat.findIndex((f) => f.name === nr || f.id === nr);
          if (k >= 0) next = k;
          else {
            next = flat.length;
            error = `setNextRequest: no request named "${nr}" — run stopped`;
          }
        }
      } catch (e) {
        error = String(e);
        ok = false;
      }
      results.push({
        id: `${item.id}#${results.length}`,
        name: item.name,
        method: item.request.method,
        status,
        ok,
        timeMs: performance.now() - t0,
        testsPassed,
        testsFailed,
        error,
      });
      // Bail if this run was superseded (closed, or a newer run started).
      if (runToken !== myToken) return;
      const cur = get().runnerState;
      if (!cur) return;
      set({
        runnerState: { ...cur, done: results.length, total: Math.max(cur.total, results.length), results: [...results] },
      });
      i = next;
    }
    if (runToken !== myToken) return;
    const cur = get().runnerState;
    if (cur) set({ runnerState: { ...cur, running: false } });
    get().refreshHistory();
  },

  rt: {
    status: "idle",
    protocol: "",
    connId: null,
    messages: [],
    open: null,
    error: null,
    ownerTabId: null,
  },

  sidebarTab: "history",

  setRequest: (r) => {
    set({ request: r });
    persistSoon();
  },
  setRequestName: (name) => {
    set({ requestName: name });
    persistSoon();
  },
  patch: (partial) => {
    set((s) => ({ request: { ...s.request, ...partial } }));
    persistSoon();
  },
  newRequest: () => {
    dropOwnedRealtime();
    bumpToken(get().activeTabId);
    set(flatFromTab(freshTab()));
    persistTabs();
  },

  // --- Tabs ---
  newTab: () => {
    const committed = commitActive();
    const tab = freshTab();
    set({ tabs: [...committed, tab], activeTabId: tab.id, ...flatFromTab(tab) });
    persistTabs();
  },
  switchTab: (id) => {
    if (id === get().activeTabId) return;
    const committed = commitActive();
    const target = committed.find((t) => t.id === id);
    if (!target) return;
    set({ tabs: committed, activeTabId: id, ...flatFromTab(target) });
    persistTabs();
  },
  closeTab: (id) => {
    bumpToken(id); // drop any in-flight result for the closed tab
    const committed = commitActive();
    const wasActive = id === get().activeTabId;
    const idx = committed.findIndex((t) => t.id === id);
    const remaining = committed.filter((t) => t.id !== id);
    if (remaining.length === 0) {
      const tab = freshTab();
      set({ tabs: [tab], activeTabId: tab.id, ...flatFromTab(tab) });
      persistTabs();
      return;
    }
    if (wasActive) {
      const next = remaining[Math.min(idx, remaining.length - 1)];
      set({ tabs: remaining, activeTabId: next.id, ...flatFromTab(next) });
    } else {
      set({ tabs: remaining });
    }
    persistTabs();
  },
  updateTab: (tabId, partial) => {
    if (get().activeTabId === tabId) {
      set(partial);
    } else {
      set({ tabs: get().tabs.map((t) => (t.id === tabId ? { ...t, ...partial } : t)) });
    }
  },

  send: async () => {
    const { request } = get();
    if (!request.url.trim()) {
      set({ error: "Enter a URL to send a request." });
      return;
    }
    const tabId = get().activeTabId;
    const token = bumpToken(tabId);
    get().updateTab(tabId, {
      loading: true,
      error: null,
      response: null,
      responseTab: "body",
      testResults: [],
      scriptLogs: [],
      visualizer: null,
    });

    const src = get().collectionSource;
    const col = src ? get().collections.find((c) => c.id === src.collectionId) : undefined;
    const env = get().envs.find((e) => e.id === get().activeEnvId);
    const name = get().requestName || src?.itemName || "Request";
    const before = get().scopesFor(col?.id);
    // History records the ORIGINAL authored request (so replay re-runs scripts
    // cleanly), not the pre-script-mutated one.
    const r = await executeWithScripts(request, {
      col,
      itemId: src?.itemId,
      name,
      scopes: before,
      info: {
        requestName: name,
        requestId: src?.itemId,
        environmentName: env?.name,
        collectionName: col?.name,
      },
      historyRequest: request,
    });
    // Scripts' changes to globals / collection / environment variables stick,
    // as in Postman; local (pm.variables) values end with the request.
    await get().persistScopes(before, r.scopes, col?.id);

    if (reqTokens.get(tabId) === token) {
      get().updateTab(tabId, {
        response: r.response,
        error: r.skipped ? "Not sent: a pre-request script called pm.execution.skipRequest()." : r.error,
        loading: false,
        testResults: r.tests,
        scriptLogs: r.logs,
        visualizer: r.visualizer,
      });
    }
    get().refreshHistory();
    persistTabs();
  },

  init: async () => {
    // Restore the workspace tabs from the last session.
    try {
      const raw = LS.get("pulse.tabs", "");
      if (raw) {
        const data = JSON.parse(raw);
        if (data && Array.isArray(data.tabs) && data.tabs.length) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const tabs: Tab[] = data.tabs.map((d: any) => {
            // Merge over defaults, then re-assert that collection-shaped array
            // fields are arrays (guards a corrupted/tampered localStorage blob
            // from crashing the UI at `request.headers.filter(...)`).
            let req = { ...defaultRequest(), ...(d.request || {}) };
            if (!Array.isArray(req.headers)) req.headers = [];
            if (!Array.isArray(req.queryParams)) req.queryParams = [];
            if (!Array.isArray(req.pathVariables)) req.pathVariables = [];
            if (!req.body || typeof req.body !== "object") req.body = defaultRequest().body;
            if (typeof req.url !== "string") req.url = "";
            // Older tabs kept params outside the URL; mirror them into it.
            req = normalizeUrlParams(req);
            const mode: RequestMode =
              d.requestMode === "ws" || d.requestMode === "sse" ? d.requestMode : "http";
            req.mode = mode;
            // Restore the collection link only if it's well-formed.
            const cs = d.collectionSource;
            const collectionSource: CollectionSource | null =
              cs &&
              typeof cs === "object" &&
              typeof cs.collectionId === "string" &&
              typeof cs.itemId === "string" &&
              typeof cs.itemName === "string" &&
              typeof cs.collectionName === "string"
                ? {
                    collectionId: cs.collectionId,
                    itemId: cs.itemId,
                    itemName: cs.itemName,
                    collectionName: cs.collectionName,
                  }
                : null;
            return {
              ...freshTab(),
              id: typeof d.id === "string" ? d.id : crypto.randomUUID(),
              name: typeof d.name === "string" ? d.name : "",
              request: req,
              activeId: d.activeId ?? null,
              requestMode: mode,
              collectionSource,
            };
          });
          const activeTabId = tabs.some((t) => t.id === data.activeTabId)
            ? data.activeTabId
            : tabs[0].id;
          const active = tabs.find((t) => t.id === activeTabId)!;
          set({ tabs, activeTabId, ...flatFromTab(active) });
        }
      }
    } catch {
      /* ignore malformed */
    }

    // Restore monitored endpoints.
    try {
      const raw = LS.get("pulse.monitors", "");
      if (raw) {
        const list = JSON.parse(raw);
        if (Array.isArray(list)) {
          set({
            monitors: list
              .filter(
                (m: unknown): m is Monitor =>
                  !!m &&
                  typeof (m as Monitor).url === "string" &&
                  // Only http(s) — monitors auto-poll on launch, so a tampered
                  // store must not be able to point them at other schemes.
                  /^https?:\/\//i.test((m as Monitor).url),
              )
              .map((m: Monitor) => ({
                id: typeof m.id === "string" ? m.id : crypto.randomUUID(),
                url: m.url,
                intervalSec:
                  typeof m.intervalSec === "number" && m.intervalSec >= 5 ? m.intervalSec : 60,
              })),
          });
        }
      }
    } catch {
      /* ignore malformed */
    }

    await Promise.all([
      get().refreshSaved(),
      get().refreshHistory(),
      get().refreshEnvs(),
      get().refreshCollections(),
    ]);
    try {
      set({ activeEnvId: await api.getActiveEnv() });
    } catch {
      /* ignore */
    }
    try {
      set({ globals: await api.getGlobals() });
    } catch {
      /* ignore */
    }
  },

  refreshSaved: async () => {
    try {
      set({ saved: await api.listSaved() });
    } catch {
      /* ignore */
    }
  },

  refreshHistory: async () => {
    try {
      set({ history: await api.listHistory(100) });
    } catch {
      /* ignore */
    }
  },

  saveCurrent: async (name) => {
    const { request, activeId } = get();
    const item: SavedRequest = {
      id: activeId ?? "",
      name: name.trim() || "Untitled request",
      request,
      createdAt: 0,
      updatedAt: 0,
    };
    const saved = await api.saveRequest(item);
    // "Save as new" forks the request into the Saved list; it is now linked to
    // that saved item (activeId), no longer to any origin collection item.
    set({ activeId: saved.id, requestName: saved.name, collectionSource: null });
    persistSoon();
    await get().refreshSaved();
  },

  removeSaved: async (id) => {
    await api.deleteSaved(id);
    if (get().activeId === id) set({ activeId: null });
    await get().refreshSaved();
  },

  clearHistory: async () => {
    await api.clearHistory();
    await get().refreshHistory();
  },

  loadSaved: (item) => {
    dropOwnedRealtime();
    bumpToken(get().activeTabId);
    set({
      ...flatFromTab(freshTab()),
      request: prepareLoaded(item.request),
      requestMode: modeOf(item.request),
      activeId: item.id,
      requestName: item.name,
    });
    persistTabs();
  },

  loadHistory: (entry) => {
    dropOwnedRealtime();
    bumpToken(get().activeTabId);
    set({
      ...flatFromTab(freshTab()),
      request: prepareLoaded(entry.request),
      requestMode: modeOf(entry.request),
    });
    persistTabs();
  },

  loadRequest: (req, name = "") => {
    dropOwnedRealtime();
    bumpToken(get().activeTabId);
    set({
      ...flatFromTab(freshTab()),
      request: prepareLoaded(req),
      requestMode: modeOf(req),
      requestName: name,
    });
    persistTabs();
  },

  loadCollectionRequest: (source, req) => {
    dropOwnedRealtime();
    bumpToken(get().activeTabId);
    set({
      ...flatFromTab(freshTab()),
      request: prepareLoaded(req),
      requestMode: modeOf(req),
      requestName: source.itemName,
      collectionSource: source,
    });
    persistTabs();
  },

  updateCollectionRequest: async () => {
    const { collectionSource, request, requestName } = get();
    if (!collectionSource) return;
    const col = get().collections.find((c) => c.id === collectionSource.collectionId);
    if (!col) throw new Error("The source collection no longer exists.");
    const newName = requestName.trim() || collectionSource.itemName;

    // Walk the tree and replace the matching item's request (and name) in place.
    let found = false;
    const patchItems = (items: CollectionItem[]): CollectionItem[] =>
      items.map((it) => {
        if (it.id === collectionSource.itemId && it.kind === "request") {
          found = true;
          return { ...it, name: newName, request: structuredClone(request) };
        }
        if (it.children?.length) return { ...it, children: patchItems(it.children) };
        return it;
      });

    const items = patchItems(col.items);
    if (!found) throw new Error("The request is no longer in that collection.");
    await get().upsertCollection({ ...col, items });
    // Keep the in-memory source label in sync with the possibly-renamed item.
    set({ collectionSource: { ...collectionSource, itemName: newName } });
    persistSoon();
  },

  // --- Collections ---
  refreshCollections: async () => {
    try {
      set({ collections: await api.listCollections() });
    } catch (e) {
      // Don't crash the UI, but don't hide it either — a stale list used to make
      // a successful save look like "nothing happened."
      console.error("listCollections failed:", e);
    }
  },

  upsertCollection: async (c) => {
    const saved = await api.saveCollection(c);
    await get().refreshCollections();
    return saved;
  },

  removeCollection: async (id) => {
    await api.deleteCollection(id);
    await get().refreshCollections();
  },

  addToCollection: async (collectionId, name) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return;
    const item: CollectionItem = {
      id: crypto.randomUUID(),
      name: name.trim() || "Request",
      kind: "request",
      request: structuredClone(get().request),
      children: [],
    };
    await get().upsertCollection({ ...col, items: [...col.items, item] });
  },

  duplicateCollection: async (collectionId) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return;
    const reId = (it: CollectionItem): CollectionItem => ({
      ...structuredClone(it),
      id: crypto.randomUUID(),
      children: (it.children ?? []).map(reId),
    });
    await get().upsertCollection({
      ...structuredClone(col),
      id: "",
      name: `${col.name} copy`,
      items: col.items.map(reId),
      createdAt: 0,
      updatedAt: 0,
    });
  },

  addFolder: async (collectionId, parentId, name) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return null;
    const folder: CollectionItem = {
      id: crypto.randomUUID(),
      name: name.trim() || "New folder",
      kind: "folder",
      children: [],
    };
    const items = parentId ? insertInto(col.items, parentId, folder) : [...col.items, folder];
    if (!items) return null;
    await get().upsertCollection({ ...col, items });
    return folder.id;
  },

  saveToCollection: async (collectionId, parentId, name) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) throw new Error("That collection no longer exists.");
    const clean = name.trim() || "Request";
    const request = { ...structuredClone(get().request), mode: get().requestMode };
    const item: CollectionItem = { id: crypto.randomUUID(), name: clean, kind: "request", request, children: [] };
    const items = parentId ? insertInto(col.items, parentId, item) : [...col.items, item];
    if (!items) throw new Error("That folder no longer exists.");
    await get().upsertCollection({ ...col, items });
    // The tab now edits that collection item, so Save updates it in place.
    set({
      requestName: clean,
      activeId: null,
      collectionSource: { collectionId, itemId: item.id, itemName: clean, collectionName: col.name },
    });
    persistTabs();
  },

  updateCollection: async (collectionId, partial) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return;
    await get().upsertCollection({ ...col, ...partial });
  },

  updateCollectionItem: async (collectionId, itemId, partial) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return;
    let found = false;
    const walk = (list: CollectionItem[]): CollectionItem[] =>
      list.map((it) => {
        if (it.id === itemId) {
          found = true;
          return { ...it, ...partial };
        }
        return it.children?.length ? { ...it, children: walk(it.children) } : it;
      });
    const items = walk(col.items);
    if (found) await get().upsertCollection({ ...col, items });
  },

  renameCollectionItem: async (collectionId, itemId, name) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return;
    const clean = name.trim();
    if (!clean) return;
    let found = false;
    const walk = (items: CollectionItem[]): CollectionItem[] =>
      items.map((it) => {
        if (it.id === itemId) {
          found = true;
          return { ...it, name: clean };
        }
        if (it.children?.length) return { ...it, children: walk(it.children) };
        return it;
      });
    const items = walk(col.items);
    if (!found) return;
    await get().upsertCollection({ ...col, items });
    // Keep the loaded request's label in sync if it's the one we renamed.
    const src = get().collectionSource;
    if (src && src.collectionId === collectionId && src.itemId === itemId) {
      set({ collectionSource: { ...src, itemName: clean }, requestName: clean });
    }
  },

  duplicateCollectionItem: async (collectionId, itemId) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return;
    const cloneDeep = (it: CollectionItem): CollectionItem => ({
      ...structuredClone(it),
      id: crypto.randomUUID(),
      children: (it.children ?? []).map(cloneDeep),
    });
    let done = false;
    const walk = (items: CollectionItem[]): CollectionItem[] => {
      const out: CollectionItem[] = [];
      for (const it of items) {
        out.push(it.children?.length ? { ...it, children: walk(it.children) } : it);
        if (!done && it.id === itemId) {
          const dup = cloneDeep(it);
          dup.name = `${it.name} copy`;
          out.push(dup); // insert the copy right after the original
          done = true;
        }
      }
      return out;
    };
    const items = walk(col.items);
    if (!done) return;
    await get().upsertCollection({ ...col, items });
  },

  deleteCollectionItem: async (collectionId, itemId) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return;
    let removed = false;
    const walk = (items: CollectionItem[]): CollectionItem[] =>
      items
        .filter((it) => {
          if (it.id === itemId) {
            removed = true;
            return false;
          }
          return true;
        })
        .map((it) => (it.children?.length ? { ...it, children: walk(it.children) } : it));
    const items = walk(col.items);
    if (!removed) return;
    await get().upsertCollection({ ...col, items });
    // If the loaded request lived in what we deleted, detach it so Save doesn't
    // write back to a gone item.
    const src = get().collectionSource;
    if (src && src.collectionId === collectionId && src.itemId === itemId) {
      set({ collectionSource: null });
    }
  },

  setCollectionItemAuth: async (collectionId, itemId, auth) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return;
    let found = false;
    const walk = (items: CollectionItem[]): CollectionItem[] =>
      items.map((it) => {
        if (it.id === itemId) {
          found = true;
          return { ...it, auth };
        }
        if (it.children?.length) return { ...it, children: walk(it.children) };
        return it;
      });
    const items = walk(col.items);
    if (!found) return;
    await get().upsertCollection({ ...col, items });
  },

  importPostman: async (jsonTexts) => {
    let collections = 0;
    let requests = 0;
    let environments = 0;
    let globals = 0;
    for (const text of jsonTexts) {
      let parsed;
      try {
        parsed = parsePostman(text);
      } catch {
        continue; // skip invalid files
      }
      for (const c of parsed.collections) {
        await api.saveCollection(c);
        collections++;
      }
      for (const e of parsed.environments) {
        await api.saveEnv(e);
        environments++;
      }
      if (parsed.globals.length) {
        // Imported values win; existing globals with other names stay.
        const incoming = new Map(parsed.globals.map((g) => [g.key, g]));
        const merged = [
          ...get().globals.filter((g) => !incoming.has(g.key)),
          ...parsed.globals,
        ];
        await get().setGlobals(merged);
        globals += parsed.globals.length;
      }
      requests += parsed.requestCount;
    }
    await Promise.all([get().refreshCollections(), get().refreshEnvs()]);
    if (collections === 0 && environments === 0 && globals === 0) {
      throw new Error(
        "No Postman collections, environments or globals found. Make sure the file is a Postman v2.0/v2.1 export.",
      );
    }
    return { collections, requests, environments, globals };
  },

  importOpenApi: async (texts, urlHint) => {
    let collections = 0;
    let requests = 0;
    const errors: string[] = [];
    for (const text of texts) {
      try {
        const { collection, requestCount } = parseOpenApi(text, urlHint);
        await api.saveCollection(collection);
        collections++;
        requests += requestCount;
      } catch (e) {
        errors.push(String(e));
      }
    }
    await get().refreshCollections();
    if (collections === 0) {
      throw new Error(errors[0] ?? "No OpenAPI/Swagger spec found in the input.");
    }
    return { collections, requests, environments: 0 };
  },

  // --- Environments ---
  refreshEnvs: async () => {
    try {
      set({ envs: await api.listEnvs() });
    } catch {
      /* ignore */
    }
  },

  upsertEnv: async (env) => {
    await api.saveEnv(env);
    await get().refreshEnvs();
  },

  removeEnv: async (id) => {
    await api.deleteEnv(id);
    if (get().activeEnvId === id) await get().setActiveEnvId(null);
    await get().refreshEnvs();
  },

  setActiveEnvId: async (id) => {
    // Clear session script-vars so a previous env's script overrides don't leak.
    set({ activeEnvId: id, scriptVars: {} });
    try {
      await api.setActiveEnv(id);
    } catch {
      /* ignore */
    }
  },

  /** Every variable a request in the current tab can see, flattened. */
  activeVars: () => flattenScopes(get().scopesFor(get().collectionSource?.collectionId)),

  scopesFor: (collectionId) => {
    const s = get();
    const col = collectionId ? s.collections.find((c) => c.id === collectionId) : undefined;
    const env = s.envs.find((e) => e.id === s.activeEnvId);
    return {
      globals: kvMap(s.globals),
      collection: kvMap(col?.variables),
      // With no environment selected, scripts write to a session-only scope.
      environment: env ? kvMap(env.variables) : { ...s.scriptVars },
      local: {},
      iterationData: {},
    };
  },

  persistScopes: async (before, after, collectionId) => {
    if (!sameMap(before.globals, after.globals)) {
      await get().setGlobals(mergeKv(get().globals, before.globals, after.globals));
    }
    if (collectionId && !sameMap(before.collection, after.collection)) {
      const col = get().collections.find((c) => c.id === collectionId);
      if (col) {
        await get().upsertCollection({ ...col, variables: mergeKv(col.variables, before.collection, after.collection) });
      }
    }
    if (!sameMap(before.environment, after.environment)) {
      const env = get().envs.find((e) => e.id === get().activeEnvId);
      if (env) await get().upsertEnv({ ...env, variables: mergeKv(env.variables, before.environment, after.environment) });
      else set({ scriptVars: { ...after.environment } });
    }
  },

  globals: [],
  setGlobals: async (vars) => {
    set({ globals: vars });
    try {
      await api.setGlobals(vars);
    } catch (e) {
      console.error("setGlobals failed:", e);
    }
  },

  consoleEntries: [],
  consoleOpen: false,
  setConsoleOpen: (open) => set({ consoleOpen: open }),
  clearConsole: () => set({ consoleEntries: [] }),

  // --- Profiler ---
  runProfile: async (n, concurrency = 1) => {
    const { request } = get();
    if (!request.url.trim()) {
      set({ error: "Enter a URL to profile." });
      return;
    }
    const tabId = get().activeTabId;
    const token = bumpToken(tabId);
    const vars = get().activeVars();
    const conc = Math.max(1, Math.min(concurrency, n));

    const results: Timings[] = [];
    const statuses: number[] = [];
    let errors = 0;
    let done = 0;
    const start = performance.now();
    const live = () => reqTokens.get(tabId) === token;

    const snapshot = (running: boolean) =>
      get().updateTab(tabId, {
        profile: {
          running,
          done,
          total: n,
          results: [...results],
          concurrency: conc,
          durationMs: performance.now() - start,
          statuses: [...statuses],
          errors,
        },
      });

    get().updateTab(tabId, {
      profile: {
        running: true,
        done: 0,
        total: n,
        results: [],
        concurrency: conc,
        durationMs: 0,
        statuses: [],
        errors: 0,
      },
      responseTab: "profile",
    });

    // Worker pool: `conc` workers pull from a shared counter until all N done.
    let next = 0;
    const worker = async () => {
      while (live()) {
        const i = next++;
        if (i >= n) return;
        try {
          const r = await api.probeRequest(request, vars);
          results.push(r.timings);
          statuses.push(r.status);
        } catch {
          errors++;
        }
        done++;
        if (!live()) return;
        snapshot(done < n);
      }
    };
    await Promise.all(Array.from({ length: conc }, () => worker()));
    if (!live()) return;
    snapshot(false);
  },

  clearProfile: () => set({ profile: null }),

  setSidebarTab: (t) => set({ sidebarTab: t }),
  setBuilderTab: (t) => set({ builderTab: t }),
  setResponseTab: (t) => set({ responseTab: t }),
  setBodyView: (v) => set({ bodyView: v }),
  setRequestMode: (m) => {
    // Switching protocol tears down any live realtime connection.
    if (m !== get().requestMode && get().rt.connId) get().rtDisconnect();
    // Mirror the mode onto the request itself so Save/collections store it and
    // a saved WebSocket/SSE request reopens in the same mode.
    get().updateTab(get().activeTabId, {
      requestMode: m,
      request: { ...get().request, mode: m },
    });
    persistSoon();
  },

  // --- Realtime (WebSocket / SSE) ---
  rtConnect: async () => {
    // Tear down any existing connection first (single active connection).
    await get().rtDisconnect();

    const mode = get().requestMode;
    if (mode !== "ws" && mode !== "sse") return;
    let request = get().request;
    if (!request.url.trim()) {
      set({ rt: { ...freshRt(), status: "error", error: "Enter a URL to connect." } });
      return;
    }
    // Same resolution as an HTTP send: collection/folder-inherited auth here,
    // {{variables}} (env + script + dynamic) in the backend.
    if (request.auth.kind === "inherit") {
      const src = get().collectionSource;
      const col = src ? get().collections.find((c) => c.id === src.collectionId) : undefined;
      request = resolveRequestAuth(structuredClone(request), col, src?.itemId);
    }
    const vars = get().activeVars();

    const myEpoch = ++rtEpoch;
    set({
      rt: {
        status: "connecting",
        protocol: mode === "ws" ? "WebSocket" : "SSE",
        connId: null,
        messages: appendMsg([], "system", `Connecting to ${request.url}…`),
        open: null,
        error: null,
        ownerTabId: get().activeTabId,
      },
    });

    const channel = new api.Channel<StreamEvent>();
    // Ignore events once a newer connect/disconnect has superseded this attempt.
    channel.onmessage = (ev) => {
      if (myEpoch === rtEpoch) handleStreamEvent(ev);
    };

    try {
      const id =
        mode === "ws"
          ? await api.wsConnect(request, vars, channel)
          : await api.sseConnect(request, vars, channel);
      // Only adopt the id if we're still the current attempt.
      if (myEpoch === rtEpoch) set((s) => ({ rt: { ...s.rt, connId: id } }));
      else {
        // Superseded while connecting — close the now-orphaned connection.
        if (mode === "ws") api.wsClose(id).catch(() => {});
        else api.sseClose(id).catch(() => {});
      }
    } catch (e) {
      if (myEpoch === rtEpoch) set((s) => ({ rt: { ...s.rt, status: "error", error: String(e) } }));
    }
  },

  rtSend: async (text: string) => {
    const { rt } = get();
    if (rt.status !== "open" || !rt.connId) return;
    if (rt.ownerTabId !== get().activeTabId) return; // not this tab's connection
    if (get().requestMode !== "ws") return; // SSE is receive-only
    try {
      await api.wsSend(rt.connId, text);
    } catch (e) {
      set((s) => ({ rt: { ...s.rt, messages: appendMsg(s.rt.messages, "error", String(e)) } }));
    }
  },

  rtDisconnect: async () => {
    const { rt } = get();
    // Orphan any events the connection we're tearing down may still emit.
    rtEpoch++;
    if (!rt.connId) {
      if (rt.status === "connecting" || rt.status === "open") {
        set((s) => ({ rt: { ...s.rt, status: "closed" } }));
      }
      return;
    }
    const id = rt.connId;
    // Set terminal state immediately — we no longer trust async trailing events.
    set((s) => ({
      rt: {
        ...s.rt,
        status: "closed",
        connId: null,
        messages: appendMsg(s.rt.messages, "system", "Disconnected"),
      },
    }));
    try {
      // Close via the ACTUAL connection's protocol, not the current mode
      // (the user may have switched tabs/mode while a socket is live).
      if (rt.protocol === "SSE") await api.sseClose(id);
      else await api.wsClose(id);
    } catch {
      /* already gone */
    }
  },

  rtClear: () => set((s) => ({ rt: { ...s.rt, messages: [] } })),
  };
});
