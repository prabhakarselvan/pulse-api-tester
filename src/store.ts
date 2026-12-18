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
import type { McpPrompt, McpResource, McpTool } from "./lib/mcp";
import { defaultRequest } from "./lib/samples";
import { parseWsdlCollection } from "./lib/wsdlImport";
import { callKind, decodeMessage, findMethod, fromBase64, toBase64, type Schema } from "./lib/protobuf";
import { encodeText, ensureSchema, schemaSource } from "./lib/grpcSchemaStore";
import { requestTag } from "./lib/format";
import { parsePostman } from "./lib/postman";
import { looksLikeHar, looksLikeInsomnia, parseHar, parseInsomnia } from "./lib/importers";
import { parseOpenApi } from "./lib/openapi";
import { inheritedAuthOwner, resolveRequestAuth } from "./lib/authResolve";
import { refreshIfExpired } from "./lib/oauth";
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
  | "docs"
  // gRPC requests:
  | "message"
  | "definition";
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
export type RequestMode = "http" | "ws" | "sse" | "socketio" | "mcp" | "mqtt" | "grpc";

export interface GrpcLogEntry {
  id: number;
  direction: "sent" | "received" | "info" | "error";
  text: string;
  /** Milliseconds since the call started. */
  ms: number;
  size?: number;
  /** The raw message (base64) when it couldn't be decoded. */
  raw?: string;
}
export interface GrpcState {
  status: "idle" | "calling" | "streaming" | "done" | "error";
  callId: string | null;
  ownerTabId: string | null;
  /** "package.Service/Method" */
  method: string;
  kind: "unary" | "server" | "client" | "bidi" | null;
  inputType: string;
  outputType: string;
  log: GrpcLogEntry[];
  headers: [string, string][];
  trailers: [string, string][];
  code: number | null;
  statusName: string;
  statusMessage: string;
  ms: number | null;
  open: { httpVersion: string; remoteAddr: string; tls: boolean; ms: number } | null;
  /** The call couldn't start (bad JSON, unknown method, can't connect). */
  error: string | null;
  /** We sent our last message (End streaming). */
  halfClosed: boolean;
  startedAt: number;
}

export interface McpLogEntry {
  id: number;
  at: number;
  direction: "sent" | "received" | "stderr" | "info" | "error";
  text: string;
}

/** The (single) MCP session. */
export interface McpState {
  status: "idle" | "connecting" | "open" | "closed" | "error";
  connId: string | null;
  /** initialize result: serverInfo, capabilities, protocolVersion, instructions */
  server: Record<string, unknown> | null;
  tools: McpTool[];
  resources: McpResource[];
  prompts: McpPrompt[];
  log: McpLogEntry[];
  error: string | null;
  ownerTabId: string | null;
}
/** Modes that hold a live connection (WebSocket transport or SSE). */
export const isRealtimeMode = (m: RequestMode) => m !== "http";

export type RtStatus = "idle" | "connecting" | "open" | "closed" | "error";

export interface RtMessage {
  id: number;
  direction: "sent" | "received" | "info" | "error" | "system";
  text: string;
  bytes?: number;
  binary?: boolean;
  /** Binary frame contents (base64, first 1 MB). */
  base64?: string;
  /** MQTT: topic, QoS, retained flag. */
  topic?: string;
  qos?: number;
  retain?: boolean;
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
  url?: string;
  /** 0-based iteration this result belongs to. */
  iteration: number;
  status?: number;
  ok: boolean;
  timeMs: number;
  testsPassed: number;
  testsFailed: number;
  tests?: TestResult[];
  error?: string;
}

/** A request offered in the runner's setup list. */
export interface RunnerItem {
  id: string;
  name: string;
  /** Folder path, e.g. "Users / Admin" ("" at the top level). */
  path: string;
  method: string;
  selected: boolean;
}

export interface RunOptions {
  iterations: number;
  /** Pause between requests, in ms. */
  delayMs: number;
  /** Rows from a CSV/JSON data file: one per iteration (pm.iterationData). */
  data: Record<string, string>[] | null;
  dataFileName?: string;
  stopOnFailure: boolean;
  /** Save variable changes scripts make (environment, collection, globals). */
  keepVariables: boolean;
}

/** The collection runner: configure (setup), then run. */
export interface RunnerState {
  phase: "setup" | "running" | "done";
  collectionId: string;
  /** Set when only one folder of the collection is being run. */
  folderId?: string;
  collectionName: string;
  /** What is being run: the collection, or "Folder · name". */
  scopeLabel: string;
  items: RunnerItem[];
  options: RunOptions;
  running: boolean;
  total: number;
  done: number;
  iteration: number;
  results: RunnerResult[];
  startedAt?: number;
  finishedAt?: number;
  stopped?: boolean;
  /** Requests left out because they aren't HTTP (gRPC, WebSocket, MQTT…). */
  excluded?: { name: string; tag: string }[];
}

/** A monitored endpoint or collection, run on a schedule while the app is open. */
export interface Monitor {
  id: string;
  /** "url" (default): GET one endpoint; "collection": run a collection with its scripts and tests. */
  kind?: "url" | "collection";
  url: string;
  intervalSec: number;
  collectionId?: string;
  /** Environment for collection runs: undefined = the active one, null = none. */
  envId?: string | null;
  /** Show a system notification when the monitor starts failing or recovers. */
  notify?: boolean;
}

export interface MonitorResult {
  ok: boolean;
  status?: number;
  latencyMs: number;
  certExpiryDays?: number;
  checkedAt: number;
  error?: string;
  history: number[];
  /** Collection runs: tests passed / failed, requests sent, and what failed. */
  passed?: number;
  failed?: number;
  requests?: number;
  failures?: string[];
  /** Recent outcomes (newest last). */
  runs?: { at: number; ok: boolean }[];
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
  /** The name + request as last opened or saved; differs ⇒ unsaved changes. */
  baseline?: { name: string; request: HttpRequest } | null;
}

/** Deep equality for plain JSON data (requests). */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    // undefined and "" / missing optional fields count as equal
    return (a === undefined || a === "") && (b === undefined || b === "");
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => jsonEqual(v, bb[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
  for (const k of keys) if (!jsonEqual(ao[k], bo[k])) return false;
  return true;
}

/** True when a tab's request (or name) differs from what was last opened or saved. */
export function tabIsDirty(name: string, request: HttpRequest, baseline: Tab["baseline"]): boolean {
  if (!baseline) return false;
  return name.trim() !== baseline.name.trim() || !jsonEqual(request, baseline.request);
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
  /** Active tab's name + request as last opened/saved (unsaved-changes check). */
  baseline: Tab["baseline"];
  /** A tab whose close is waiting for a second click (it has unsaved changes). */
  closeArmedTabId: string | null;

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
  /** Close, but a tab with unsaved changes needs a second request within 3s. */
  requestCloseTab: (id: string) => void;
  switchTab: (id: string) => void;
  duplicateTab: (id: string) => void;
  /** Close every other tab (or all) except those with unsaved changes; returns how many were kept. */
  closeOtherTabs: (keepId: string | null) => number;
  reopenClosedTab: () => void;
  closedTabCount: number;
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
  /** Send a frame; `binary` = `text` is base64 bytes. */
  rtSend: (text: string, binary?: boolean) => Promise<void>;
  rtDisconnect: () => Promise<void>;
  rtClear: () => void;
  /** MQTT on the open connection: subscribe, unsubscribe or publish. */
  mqttAction: (
    action:
      | { kind: "subscribe"; topic: string; qos: number }
      | { kind: "unsubscribe"; topic: string }
      | { kind: "publish"; topic: string; payload: string; qos: number; retain: boolean; base64: boolean },
  ) => Promise<void>;

  mcp: McpState;
  mcpConnect: () => Promise<void>;
  mcpDisconnect: () => Promise<void>;
  /** One JSON-RPC request on the open session (errors are thrown). */
  mcpCall: (method: string, params?: unknown) => Promise<unknown>;
  /** Re-list tools, resources and prompts. */
  mcpRefresh: () => Promise<void>;
  mcpClearLog: () => void;

  grpc: GrpcState;
  /** Call the request's method (opens the stream for streaming methods). */
  grpcInvoke: () => Promise<void>;
  /** Client/bidi streaming: send the editor's message on the open stream. */
  grpcSend: () => Promise<void>;
  /** Client/bidi streaming: no more messages (the server can still reply). */
  grpcEndStream: () => Promise<void>;
  grpcCancel: () => Promise<void>;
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
  /** Save the active request where it already lives (its collection item or
   *  Saved entry). Returns false when it has no home yet (needs Save as). */
  saveInPlace: () => Promise<boolean>;
  /** Vault secret names ({{vault:name}}); values stay in the Keychain. */
  vaultNames: string[];
  vaultStorage: string;
  refreshVault: () => Promise<void>;
  setVaultSecret: (name: string, value: string) => Promise<void>;
  deleteVaultSecret: (name: string) => Promise<void>;
  /** Save requests that already have a home automatically after edits. */
  autosave: boolean;
  setAutosave: (on: boolean) => void;
  removeSaved: (id: string) => Promise<void>;
  clearHistory: () => Promise<void>;
  loadSaved: (item: SavedRequest) => void;
  loadHistory: (entry: HistoryEntry) => void;
  loadRequest: (req: HttpRequest, name?: string) => void;
  loadCollectionRequest: (source: CollectionSource, req: HttpRequest) => void;
  /** A short message under the URL bar (e.g. an environment switch). */
  notice: string | null;
  flashNotice: (text: string) => void;
  /** Save the current request back into its origin collection item. */
  updateCollectionRequest: () => Promise<void>;

  // Collection runner (request chaining).
  runnerState: RunnerState | null;
  /** Open the runner for a collection (or one folder of it), ready to configure. */
  runCollection: (collectionId: string, folderId?: string) => Promise<void>;
  setRunnerItems: (items: RunnerItem[]) => void;
  setRunnerOptions: (partial: Partial<RunOptions>) => void;
  /** Run the selected requests with the current options. */
  startRun: () => Promise<void>;
  /** Stop a run in progress (results so far are kept). */
  stopRun: () => void;
  closeRunner: () => void;

  // Endpoint monitors.
  monitors: Monitor[];
  monitorResults: Record<string, MonitorResult>;
  addMonitor: (url: string, intervalSec?: number) => void;
  addCollectionMonitor: (collectionId: string, intervalSec: number, envId: string | null | undefined, notify: boolean) => void;
  updateMonitor: (id: string, patch: Partial<Monitor>) => void;
  removeMonitor: (id: string) => void;
  checkMonitor: (id: string) => Promise<void>;
  tickMonitors: () => void;

  // Collections.
  refreshCollections: () => Promise<void>;
  upsertCollection: (c: Collection) => Promise<Collection>;
  removeCollection: (id: string) => Promise<void>;
  /** The most recent thing moved to the Trash (for an Undo link). */
  lastTrashed: { id: string; name: string } | null;
  clearLastTrashed: () => void;
  /** Put a deleted thing back; returns a message for the user. */
  restoreTrash: (id: string) => Promise<string>;
  addToCollection: (collectionId: string, name: string) => Promise<void>;
  /** Copy a whole collection (fresh ids), named "<name> copy". */
  duplicateCollection: (collectionId: string) => Promise<void>;
  /** Move a request/folder: into `parentId` (null = top level) of `toCollectionId`,
   *  before `beforeId` (null = at the end). Returns false when the move isn't allowed. */
  moveCollectionItem: (
    fromCollectionId: string,
    itemId: string,
    toCollectionId: string,
    parentId: string | null,
    beforeId: string | null,
  ) => Promise<boolean>;
  /** Create a folder at the collection root or inside `parentId`; returns its id. */
  addFolder: (collectionId: string, parentId: string | null, name: string) => Promise<string | null>;
  /** Save the current request as a new item in a collection (root or folder). */
  saveToCollection: (collectionId: string, parentId: string | null, name: string) => Promise<void>;
  /** Change collection-level settings (variables, scripts, docs, auth, name). */
  updateCollection: (
    collectionId: string,
    partial: Partial<Pick<Collection, "name" | "auth" | "variables" | "description" | "preRequestScript" | "postResponseScript" | "pinnedEnvId">>,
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
  /** WSDL → a collection with one request per SOAP operation. */
  importWsdl: (texts: string[], urlHint?: string) => Promise<ImportSummary>;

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

const freshTab = (): Tab => freshTabWith(defaultRequest());
const freshTabWith = (request: HttpRequest): Tab => ({
  id: crypto.randomUUID(),
  name: "",
  request,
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
  // A new tab starts clean; edits make it "unsaved".
  baseline: { name: "", request },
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
  baseline: t.baseline ?? null,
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
let mcpEpoch = 0;
let grpcEpoch = 0;
let grpcSeq = 0;
/** The open call's schema, so stream sends don't look it up again. */
let grpcCallSchema: Schema | null = null;
/** Sends and End on a stream go out in the order they were asked for. */
let grpcQueue: Promise<void> = Promise.resolve();
const freshGrpc = (): GrpcState => ({
  status: "idle", callId: null, ownerTabId: null, method: "", kind: null, inputType: "", outputType: "", log: [], headers: [], trailers: [],
  code: null, statusName: "", statusMessage: "", ms: null, open: null, error: null, halfClosed: false, startedAt: 0,
});
function grpcAppend(g: GrpcState, entry: Omit<GrpcLogEntry, "id" | "ms"> & { ms?: number }): GrpcLogEntry[] {
  const next = [...g.log, { ...entry, id: ++grpcSeq, ms: entry.ms ?? (g.startedAt ? Date.now() - g.startedAt : 0) }];
  return next.length > RT_MSG_CAP ? next.slice(next.length - RT_MSG_CAP) : next;
}
let mcpSeq = 0;
const freshMcp = (): McpState => ({ status: "idle", connId: null, server: null, tools: [], resources: [], prompts: [], log: [], error: null, ownerTabId: null });
function mcpAppend(log: McpLogEntry[], direction: McpLogEntry["direction"], text: string): McpLogEntry[] {
  const next = [...log, { id: ++mcpSeq, at: Date.now(), direction, text }];
  return next.length > RT_MSG_CAP ? next.slice(next.length - RT_MSG_CAP) : next;
}
function appendMsg(
  list: RtMessage[],
  direction: RtMessage["direction"],
  text: string,
  extra?: { bytes?: number; binary?: boolean; base64?: string; topic?: string; qos?: number; retain?: boolean },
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
// Recently closed tabs, newest last (⌘⇧T reopens).
const closedTabs: Tab[] = [];
let closeArmTimer: ReturnType<typeof setTimeout> | null = null;

// Monitors that are mid-check (prevents overlapping polls of the same endpoint).
const monitorInFlight = new Set<string>();
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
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
  path = "",
): { id: string; name: string; path: string; request: HttpRequest }[] {
  const out: { id: string; name: string; path: string; request: HttpRequest }[] = [];
  for (const it of items) {
    if (it.kind === "request" && it.request) out.push({ id: it.id, name: it.name, path, request: it.request });
    if (it.children?.length) out.push(...flattenRequests(it.children, path ? `${path} / ${it.name}` : it.name));
  }
  return out;
}

function findFolder(items: CollectionItem[], id: string, path = ""): { item: CollectionItem; path: string } | null {
  for (const it of items) {
    const here = path ? `${path} / ${it.name}` : it.name;
    if (it.id === id) return { item: it, path: here };
    const hit = it.children?.length ? findFolder(it.children, id, here) : null;
    if (hit) return hit;
  }
  return null;
}

const DEFAULT_RUN_OPTIONS: RunOptions = {
  iterations: 1,
  delayMs: 0,
  data: null,
  stopOnFailure: false,
  keepVariables: true,
};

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
      baseline: s.baseline,
    };
  };
  const commitActive = (): Tab[] =>
    get().tabs.map((t) => (t.id === get().activeTabId ? snapshotActive() : t));

  // Open a saved / collection / history request. If it's already open in a
  // tab, switch to that tab. Otherwise replace the active tab when it has no
  // unsaved changes (like Postman's preview tab), or open a new tab so those
  // changes are never lost.
  const openLoaded = (
    fields: Pick<Tab, "name" | "request" | "requestMode"> & Partial<Pick<Tab, "activeId" | "collectionSource">>,
    isSame?: (t: Tab) => boolean,
  ) => {
    const st = get();
    const committed = commitActive();
    if (isSame) {
      const open = committed.find(isSame);
      if (open) {
        if (open.id !== st.activeTabId) get().switchTab(open.id);
        return;
      }
    }
    const baseline = { name: fields.name, request: fields.request };
    if (tabIsDirty(st.requestName, st.request, st.baseline)) {
      const tab: Tab = { ...freshTab(), ...fields, baseline };
      set({ tabs: [...committed, tab], activeTabId: tab.id, ...flatFromTab(tab) });
    } else {
      dropOwnedRealtime();
      bumpToken(st.activeTabId);
      set({ ...flatFromTab({ ...freshTab(), ...fields, baseline }) });
    }
    persistTabs();
  };

  /** Run a collection for a monitor: every HTTP request in order, with its
   *  scripts and tests; no History or Console entries; variables aren't saved. */
  const runCollectionMonitor = async (m: Monitor) => {
    const st = get();
    const col = st.collections.find((c) => c.id === m.collectionId);
    const prev = st.monitorResults[m.id];
    const started = Date.now();
    const finish = (r: Omit<MonitorResult, "checkedAt" | "history" | "runs">) => {
      if (!get().monitors.some((x) => x.id === m.id)) return;
      const ms = Date.now() - started;
      const result: MonitorResult = {
        ...r,
        latencyMs: ms,
        checkedAt: Date.now(),
        history: [...(prev?.history ?? []), ms].slice(-30),
        runs: [...(prev?.runs ?? []), { at: Date.now(), ok: r.ok }].slice(-30),
      };
      set((s) => ({ monitorResults: { ...s.monitorResults, [m.id]: result } }));
      // Tell the user when it starts failing or recovers (not on every failed run).
      if (m.notify && prev && prev.ok !== r.ok) {
        const name = col?.name ?? "Monitor";
        void api
          .notify(r.ok ? `${name} is passing again` : `${name} is failing`, r.ok ? "All requests and tests passed." : (r.failures?.[0] ?? r.error ?? "A request failed."))
          .catch(() => {});
      }
    };
    if (!col) {
      finish({ ok: false, latencyMs: 0, error: "The collection was deleted." });
      return;
    }
    const env = m.envId === undefined ? st.envs.find((e) => e.id === st.activeEnvId) : m.envId ? st.envs.find((e) => e.id === m.envId) : undefined;
    let scopes: SandboxScopes = {
      globals: kvMap(st.globals),
      collection: kvMap(col.variables),
      environment: env ? kvMap(env.variables) : { ...st.scriptVars },
      local: {},
      iterationData: {},
    };
    const order = flattenRequests(col.items).filter((f) => !f.request.mode || f.request.mode === "http");
    let passed = 0;
    let failed = 0;
    let requests = 0;
    const failures: string[] = [];
    let i = 0;
    let steps = 0;
    while (i < order.length) {
      if (++steps > order.length * 20) {
        failures.push("Stopped: too many setNextRequest jumps");
        break;
      }
      const item = order[i];
      let next = i + 1;
      try {
        const r = await executeWithScripts(item.request, {
          col,
          itemId: item.id,
          name: item.name,
          scopes: { ...scopes, local: {} },
          info: { requestName: item.name, requestId: item.id, iteration: 0, iterationCount: 1, environmentName: env?.name, collectionName: col.name },
          noHistory: true,
          quiet: true,
        });
        scopes = { ...r.scopes, local: {} };
        for (const t of r.tests) {
          if (t.passed) passed++;
          else {
            failed++;
            failures.push(`${item.name}: ${t.name}${t.error ? ` — ${t.error}` : ""}`);
          }
        }
        if (!r.skipped) {
          requests++;
          if (!r.response) failures.push(`${item.name}: ${r.error ?? "no response"}`);
          else if (r.response.status >= 400) failures.push(`${item.name}: HTTP ${r.response.status}`);
        }
        for (const e of r.scriptErrors) failures.push(`${item.name}: script error — ${e}`);
        const nr = r.execution.nextRequest;
        if (nr === null) next = order.length;
        else if (nr !== undefined) {
          const k = order.findIndex((f) => f.name === nr || f.id === nr);
          next = k >= 0 ? k : order.length;
        }
      } catch (e) {
        failures.push(`${item.name}: ${String(e)}`);
      }
      i = next;
    }
    finish({ ok: failures.length === 0, latencyMs: 0, passed, failed, requests, failures: failures.slice(0, 20) });
  };

  /** Keep a deleted thing in the Trash (best effort: a failure never blocks the delete). */
  const moveToTrash = async (kind: api.TrashEntry["kind"], name: string, payload: unknown, collectionId: string, collectionName: string, parentId: string) => {
    try {
      const id = await api.trashPut({ kind, name: name || "(unnamed)", collectionId, collectionName, parentId, payload: JSON.stringify(payload) });
      set({ lastTrashed: { id, name: name || "(unnamed)" } });
    } catch {
      /* deleting still works without the trash */
    }
  };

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
              ...(ev.base64 !== undefined ? { base64: ev.base64 } : {}),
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
            // Only tabs with unsaved changes need their baseline stored.
            ...(tabIsDirty(t.name, t.request, t.baseline) ? { baseline: t.baseline } : {}),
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
    r.mode === "ws" || r.mode === "sse" || r.mode === "socketio" || r.mode === "mcp" || r.mode === "mqtt" || r.mode === "grpc" ? r.mode : "http";
  // Replacing the active tab's request ends any realtime connection that tab
  // owns, so a live socket never appears to belong to a different request.
  const dropOwnedRealtime = () => {
    const { rt, mcp, grpc, activeTabId } = get();
    if (mcp.connId && mcp.ownerTabId === activeTabId) void get().mcpDisconnect();
    if ((grpc.status === "calling" || grpc.status === "streaming") && grpc.ownerTabId === activeTabId) void get().grpcCancel();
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
  const saveRefreshedToken = async (
    request: HttpRequest,
    inherited: boolean,
    col: Collection | undefined,
    itemId: string | undefined,
    upd: Partial<Auth>,
  ) => {
    try {
      if (!inherited) {
        // The active tab's own OAuth 2.0 auth (same token) takes the new one.
        const st = get();
        if (st.request.auth.kind === "oauth2" && st.request.auth.refreshToken === request.auth.refreshToken) {
          st.patch({ auth: { ...st.request.auth, ...upd } });
        }
        return;
      }
      if (!col) return;
      const owner = inheritedAuthOwner(col, itemId);
      if (!owner) return;
      if (owner.folderId) {
        const folder = (function find(items: CollectionItem[]): CollectionItem | undefined {
          for (const it of items) {
            if (it.id === owner.folderId) return it;
            const hit = it.children?.length ? find(it.children) : undefined;
            if (hit) return hit;
          }
          return undefined;
        })(col.items);
        if (folder?.auth) await get().updateCollectionItem(col.id, owner.folderId, { auth: { ...folder.auth, ...upd } });
      } else if (col.auth) {
        await get().updateCollection(col.id, { auth: { ...col.auth, ...upd } });
      }
    } catch {
      /* the send still uses the refreshed token */
    }
  };

  const executeWithScripts = async (
    request: HttpRequest,
    opts: {
      col?: Collection;
      itemId?: string;
      name: string;
      scopes: SandboxScopes;
      info: SandboxInfo;
      historyRequest?: HttpRequest;
      /** Don't add to History (monitors). */
      noHistory?: boolean;
      /** Don't write to the Console (monitors). */
      quiet?: boolean;
    },
  ): Promise<ExecResult> => {
    let effective = structuredClone(request);
    // Collection/folder-inherited auth resolves before any script sees it.
    const inherited = effective.auth.kind === "inherit";
    if (inherited) effective = resolveRequestAuth(effective, opts.col, opts.itemId);
    let scopes = opts.scopes;
    const tests: TestResult[] = [];
    const logs: LogLine[] = [];
    const scriptErrors: string[] = [];
    const execution: SandboxExecution = {};
    let visualizer: VisualizerOutput | null = null;
    const out: NewConsoleEntry[] = [];

    // OAuth 2.0: renew an expired token first (auto-refresh), and keep the new
    // one where the auth lives — this request, or the folder/collection it
    // inherits from.
    try {
      const upd = await refreshIfExpired(effective.auth, flattenScopes(scopes));
      if (upd) {
        effective = { ...effective, auth: { ...effective.auth, ...upd } };
        out.push({ kind: "log", level: "info", text: "OAuth 2.0 token refreshed", source: opts.name });
        void saveRefreshedToken(request, inherited, opts.col, opts.itemId, upd);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      out.push({ kind: "log", level: "warn", text: msg, source: opts.name });
      logs.push({ level: "warn", text: msg });
    }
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
      if (!opts.quiet) addConsole(out);
      return { response: null, error: null, tests, logs, scriptErrors, scopes, execution, visualizer, skipped: true };
    }

    let response: HttpResponse | null = null;
    let error: string | null = null;
    const t0 = performance.now();
    try {
      response = opts.noHistory
        ? await api.probeRequest(effective, flattenScopes(scopes))
        : await api.sendRequest(effective, flattenScopes(scopes), opts.historyRequest ?? request);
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
    if (!opts.quiet) addConsole(out);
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
  closeArmedTabId: null,
  closedTabCount: 0,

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
  addCollectionMonitor: (collectionId, intervalSec, envId, notify) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return;
    const m: Monitor = { id: crypto.randomUUID(), kind: "collection", url: "", collectionId, intervalSec: Math.max(60, intervalSec), envId, notify };
    const monitors = [...get().monitors, m];
    set({ monitors });
    persistMonitors(monitors);
    void get().checkMonitor(m.id);
  },
  updateMonitor: (id, patch) => {
    const monitors = get().monitors.map((m) => (m.id === id ? { ...m, ...patch } : m));
    set({ monitors });
    persistMonitors(monitors);
  },
  checkMonitor: async (id) => {
    const m = get().monitors.find((x) => x.id === id);
    if (!m || monitorInFlight.has(id)) return;
    if (m.kind === "collection") {
      monitorInFlight.add(id);
      try {
        await runCollectionMonitor(m);
      } finally {
        monitorInFlight.delete(id);
      }
      return;
    }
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
  runCollection: async (collectionId, folderId) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col) return;
    runToken++; // a new setup supersedes any run in progress
    let flat = flattenRequests(col.items);
    let scopeLabel = col.name;
    if (folderId) {
      const f = findFolder(col.items, folderId);
      if (f) {
        flat = flattenRequests(f.item.children ?? [], f.path);
        scopeLabel = `${col.name} · ${f.item.name}`;
      }
    }
    // The runner sends HTTP requests; streams and calls run from their own tab.
    const isHttpReq = (r: HttpRequest) => !r.mode || r.mode === "http";
    const excluded = flat.filter((f) => !isHttpReq(f.request)).map((f) => ({ name: f.name, tag: requestTag(f.request) }));
    flat = flat.filter((f) => isHttpReq(f.request));
    const prev = get().runnerState;
    set({
      runnerState: {
        phase: "setup",
        collectionId,
        folderId,
        collectionName: col.name,
        scopeLabel,
        items: flat.map((f) => ({ id: f.id, name: f.name, path: f.path, method: f.request.method, selected: true })),
        excluded,
        // Keep the last options for the same collection (handy for reruns).
        options: prev && prev.collectionId === collectionId ? prev.options : { ...DEFAULT_RUN_OPTIONS },
        running: false,
        total: 0,
        done: 0,
        iteration: 0,
        results: [],
      },
    });
  },

  setRunnerItems: (items) => {
    const st = get().runnerState;
    if (st && st.phase === "setup") set({ runnerState: { ...st, items } });
  },

  setRunnerOptions: (partial) => {
    const st = get().runnerState;
    if (st) set({ runnerState: { ...st, options: { ...st.options, ...partial } } });
  },

  stopRun: () => {
    runToken++;
    const st = get().runnerState;
    if (st && st.running) set({ runnerState: { ...st, running: false, phase: "done", stopped: true, finishedAt: Date.now() } });
  },

  startRun: async () => {
    const st0 = get().runnerState;
    if (!st0) return;
    const col = get().collections.find((c) => c.id === st0.collectionId);
    if (!col) return;
    const byId = new Map(flattenRequests(col.items).map((f) => [f.id, f]));
    const order = st0.items.filter((it) => it.selected && byId.has(it.id)).map((it) => byId.get(it.id)!);
    const opts = st0.options;
    const iterations = Math.max(1, Math.min(10000, Math.round(opts.iterations) || 1));
    const myToken = ++runToken;
    const startedAt = Date.now();
    set({
      runnerState: {
        ...st0,
        phase: "running",
        running: true,
        total: order.length * iterations,
        done: 0,
        iteration: 0,
        results: [],
        startedAt,
        finishedAt: undefined,
        stopped: false,
      },
    });
    const live = () => runToken === myToken;
    const update = (partial: Partial<RunnerState>) => {
      const cur = get().runnerState;
      if (cur && live()) set({ runnerState: { ...cur, ...partial } });
    };

    // Variables thread through the run in memory (scripts can set them for
    // later requests); with "keep variable values" the changes are saved at
    // the end, as Postman does.
    let scopes = get().scopesFor(col.id);
    const initial = structuredClone(scopes);
    const env = get().envs.find((e) => e.id === get().activeEnvId);
    const results: RunnerResult[] = [];
    let stop = false;

    for (let iter = 0; iter < iterations && !stop; iter++) {
      const row = opts.data?.length ? opts.data[iter % opts.data.length] : {};
      scopes = { ...scopes, iterationData: { ...row } };
      update({ iteration: iter });
      let i = 0;
      let steps = 0;
      while (i < order.length) {
        // pm.execution.setNextRequest can loop; stop a runaway run.
        if (++steps > order.length * 20) {
          results.push({
            id: `stop#${results.length}`,
            name: "Run stopped",
            method: "",
            iteration: iter,
            ok: false,
            timeMs: 0,
            testsPassed: 0,
            testsFailed: 0,
            error: "Stopped after too many setNextRequest jumps — check for a loop.",
          });
          stop = true;
          break;
        }
        const item = order[i];
        let next = i + 1;
        let status: number | undefined;
        let ok = false;
        let error: string | undefined;
        let tests: TestResult[] = [];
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
              iteration: iter,
              iterationCount: iterations,
              environmentName: env?.name,
              collectionName: col.name,
            },
            historyRequest: item.request,
          });
          scopes = { ...r.scopes, local: {} };
          tests = r.tests;
          const failedTests = r.tests.filter((t) => !t.passed).length;
          if (r.skipped) {
            ok = true;
            error = "Skipped by a pre-request script";
          } else if (r.response) {
            status = r.response.status;
            ok = r.response.status < 400 && failedTests === 0;
          } else {
            error = r.error ?? "No response";
          }
          if (r.scriptErrors.length) {
            ok = false;
            error = error ?? r.scriptErrors[0];
          }
          const nr = r.execution.nextRequest;
          if (nr === null) next = order.length; // setNextRequest(null) ends this iteration
          else if (nr !== undefined) {
            const k = order.findIndex((f) => f.name === nr || f.id === nr);
            if (k >= 0) next = k;
            else {
              next = order.length;
              error = `setNextRequest: no request named "${nr}" in this run — iteration stopped`;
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
          url: item.request.url,
          iteration: iter,
          status,
          ok,
          timeMs: performance.now() - t0,
          testsPassed: tests.filter((t) => t.passed && !t.skipped).length,
          testsFailed: tests.filter((t) => !t.passed).length,
          tests,
          error,
        });
        // Bail if this run was stopped, closed or superseded.
        if (!live()) return;
        const cur = get().runnerState;
        if (!cur) return;
        update({ done: results.length, total: Math.max(cur.total, results.length), results: [...results] });
        if (opts.stopOnFailure && !ok) {
          stop = true;
          break;
        }
        i = next;
        const more = i < order.length || iter + 1 < iterations;
        if (opts.delayMs > 0 && more) {
          await new Promise((r) => setTimeout(r, Math.min(opts.delayMs, 600_000)));
          if (!live()) return;
        }
      }
    }
    if (!live()) return;
    if (opts.keepVariables) {
      try {
        await get().persistScopes(initial, { ...scopes, local: {}, iterationData: {} }, col.id);
      } catch {
        /* the run's results still stand */
      }
    }
    update({ running: false, phase: "done", finishedAt: Date.now(), stopped: stop });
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

  mcp: freshMcp(),
  mcpClearLog: () => set((s) => ({ mcp: { ...s.mcp, log: [] } })),

  grpc: freshGrpc(),
  grpcInvoke: async () => {
    if (get().grpc.callId) await get().grpcCancel();
    let request = get().request;
    const owner = get().activeTabId;
    const fail = (error: string) => {
      set((s) => ({ grpc: { ...s.grpc, status: "error", error, callId: null, ownerTabId: owner, log: grpcAppend(s.grpc, { direction: "error", text: error }) } }));
    };
    const path = request.grpc?.method?.trim() ?? "";
    if (!request.url.trim()) {
      set({ grpc: { ...freshGrpc(), status: "error", ownerTabId: owner, error: "Enter the server address, like localhost:50051 or grpcs://api.example.com." } });
      return;
    }
    if (!path) {
      set({ grpc: { ...freshGrpc(), status: "error", ownerTabId: owner, error: "Pick a method to call." } });
      return;
    }
    if (request.auth.kind === "inherit") {
      const src = get().collectionSource;
      const col = src ? get().collections.find((c) => c.id === src.collectionId) : undefined;
      request = resolveRequestAuth(structuredClone(request), col, src?.itemId);
    }
    const my = ++grpcEpoch;
    const startedAt = Date.now();
    set({ grpc: { ...freshGrpc(), status: "calling", ownerTabId: owner, method: path, startedAt, log: [] } });
    const vars = get().activeVars();
    let schema: Schema;
    try {
      schema = await ensureSchema(request, vars);
    } catch (e) {
      if (my === grpcEpoch) fail(e instanceof Error ? e.message : String(e));
      return;
    }
    if (my !== grpcEpoch) return;
    const m = findMethod(schema, path);
    if (!m) {
      fail(`${path} isn't in the ${schemaSource(request) === "proto" ? ".proto files" : "server's service list"}. Pick a method from the list.`);
      return;
    }
    const kind = callKind(m);
    set((s) => ({ grpc: { ...s.grpc, kind, inputType: m.input, outputType: m.output } }));
    let first: Uint8Array | null = null;
    if (kind === "unary" || kind === "server") {
      try {
        first = await encodeText(request.grpc?.message ?? "", m.input, schema, vars);
      } catch (e) {
        if (my === grpcEpoch) fail(e instanceof Error ? e.message : String(e));
        return;
      }
      if (my !== grpcEpoch) return; // cancelled while the message was being prepared
    }
    grpcCallSchema = schema;
    grpcQueue = Promise.resolve();
    const channel = new api.Channel<api.GrpcEvent>();
    channel.onmessage = (ev) => {
      if (my !== grpcEpoch) return;
      set((s) => {
        const g = s.grpc;
        if (ev.kind === "open") {
          return { grpc: { ...g, open: ev, log: grpcAppend(g, { direction: "info", text: `Connected to ${ev.remoteAddr || request.url.trim()} over ${ev.httpVersion}${ev.tls ? " with TLS" : " (plaintext)"} in ${Math.round(ev.ms)} ms` }) } };
        }
        if (ev.kind === "headers") return { grpc: { ...g, headers: ev.metadata } };
        if (ev.kind === "message") {
          try {
            const json = decodeMessage(schema, m.output, fromBase64(ev.data));
            return { grpc: { ...g, log: grpcAppend(g, { direction: "received", text: JSON.stringify(json, null, 2), size: ev.size }) } };
          } catch (err) {
            return { grpc: { ...g, log: grpcAppend(g, { direction: "error", text: `A reply couldn't be read as ${m.output}: ${err instanceof Error ? err.message : String(err)}`, size: ev.size, raw: ev.data }) } };
          }
        }
        const okEnd = ev.code === 0;
        return {
          grpc: {
            ...g,
            status: "done",
            callId: null,
            code: ev.code,
            statusName: ev.status,
            statusMessage: ev.message,
            trailers: ev.trailers,
            ms: ev.ms,
            log: grpcAppend(g, { direction: okEnd ? "info" : "error", text: okEnd ? `Finished: ${ev.status}` : `${ev.code} ${ev.status}${ev.message ? `: ${ev.message}` : ""}` }),
          },
        };
      });
    };
    try {
      const deadline = kind === "unary" && request.timeoutMs > 0 ? request.timeoutMs : null;
      const id = await api.grpcStart(request, vars, path, deadline, channel);
      if (my !== grpcEpoch) {
        void api.grpcCancel(id).catch(() => {});
        return;
      }
      // The call may already be over (a fast unary reply arrives before this).
      set((s) => (s.grpc.status === "done" ? {} : { grpc: { ...s.grpc, callId: id, status: kind === "client" || kind === "bidi" ? "streaming" : "calling" } }));
      if (first) {
        await api.grpcSend(id, toBase64(first)).catch(() => {});
        if (my !== grpcEpoch) return;
        // Show what went on the wire (fields left at their defaults aren't sent).
        set((s) => ({ grpc: { ...s.grpc, log: grpcAppend(s.grpc, { direction: "sent", text: JSON.stringify(decodeMessage(schema, m.input, first!, { emitDefaults: false }), null, 2), size: first!.length }) } }));
        await api.grpcEnd(id).catch(() => {});
        if (my === grpcEpoch) set((s) => ({ grpc: { ...s.grpc, halfClosed: true } }));
      }
    } catch (e) {
      if (my === grpcEpoch) fail(e instanceof Error ? e.message : String(e));
    }
  },
  grpcSend: async () => {
    const g = get().grpc;
    if (!g.callId || g.halfClosed) return;
    const my = grpcEpoch;
    const callId = g.callId;
    const request = get().request;
    const text = request.grpc?.message ?? "";
    const vars = get().activeVars();
    // Queued, so a later Send or End can't overtake this one.
    const run = grpcQueue.then(async () => {
      if (my !== grpcEpoch) return;
      try {
        const schema = grpcCallSchema ?? (await ensureSchema(request, vars));
        const bytes = await encodeText(text, g.inputType, schema, vars);
        if (my !== grpcEpoch) return;
        await api.grpcSend(callId, toBase64(bytes));
        if (my !== grpcEpoch) return;
        set((s) => ({ grpc: { ...s.grpc, log: grpcAppend(s.grpc, { direction: "sent", text: JSON.stringify(decodeMessage(schema, g.inputType, bytes, { emitDefaults: false }), null, 2), size: bytes.length }) } }));
      } catch (e) {
        if (my === grpcEpoch) set((s) => ({ grpc: { ...s.grpc, log: grpcAppend(s.grpc, { direction: "error", text: e instanceof Error ? e.message : String(e) }) } }));
      }
    });
    grpcQueue = run;
    await run;
  },
  grpcEndStream: async () => {
    const g = get().grpc;
    if (!g.callId || g.halfClosed) return;
    const my = grpcEpoch;
    const callId = g.callId;
    // No more sends from here; the End waits for the ones already queued.
    set((s) => ({ grpc: { ...s.grpc, halfClosed: true } }));
    const run = grpcQueue.then(async () => {
      if (my !== grpcEpoch) return;
      await api.grpcEnd(callId).catch(() => {});
      if (my === grpcEpoch) set((s) => ({ grpc: { ...s.grpc, log: grpcAppend(s.grpc, { direction: "info", text: "You ended the stream — waiting for the server to finish…" }) } }));
    });
    grpcQueue = run;
    await run;
  },
  grpcCancel: async () => {
    const g = get().grpc;
    grpcEpoch++;
    if (g.status !== "calling" && g.status !== "streaming") return;
    if (g.callId) await api.grpcCancel(g.callId).catch(() => {});
    set((s) => ({
      grpc: { ...s.grpc, status: "done", callId: null, code: 1, statusName: "CANCELLED", statusMessage: "You cancelled the call.", ms: s.grpc.startedAt ? Date.now() - s.grpc.startedAt : null, log: grpcAppend(s.grpc, { direction: "error", text: "Cancelled" }) },
    }));
  },
  mcpConnect: async () => {
    await get().mcpDisconnect();
    let request = get().request;
    if (!request.url.trim()) {
      set({ mcp: { ...freshMcp(), status: "error", error: request.mcp?.transport === "stdio" ? "Enter the command that starts the server." : "Enter the server's URL.", ownerTabId: get().activeTabId } });
      return;
    }
    if (request.auth.kind === "inherit") {
      const src = get().collectionSource;
      const col = src ? get().collections.find((c) => c.id === src.collectionId) : undefined;
      request = resolveRequestAuth(structuredClone(request), col, src?.itemId);
    }
    const transport = request.mcp?.transport === "stdio" ? "stdio" : "http";
    const my = ++mcpEpoch;
    set({ mcp: { ...freshMcp(), status: "connecting", ownerTabId: get().activeTabId, log: mcpAppend([], "info", `Connecting to ${request.url.trim()}…`) } });
    const channel = new api.Channel<api.McpEvent>();
    channel.onmessage = (ev) => {
      if (my !== mcpEpoch) return;
      set((s) => {
        if (ev.kind === "message") return { mcp: { ...s.mcp, log: mcpAppend(s.mcp.log, ev.direction, ev.text) } };
        if (ev.kind === "log") return { mcp: { ...s.mcp, log: mcpAppend(s.mcp.log, ev.stream === "stderr" ? "stderr" : "info", ev.text) } };
        return { mcp: { ...s.mcp, status: s.mcp.status === "error" ? "error" : "closed", connId: null, log: mcpAppend(s.mcp.log, "info", ev.reason) } };
      });
    };
    try {
      const r = await api.mcpConnect(request, get().activeVars(), transport, request.mcp?.env ?? [], channel);
      if (my !== mcpEpoch) {
        void api.mcpClose(r.id).catch(() => {});
        return;
      }
      set((s) => ({ mcp: { ...s.mcp, status: "open", connId: r.id, server: r.server } }));
      await get().mcpRefresh();
    } catch (e) {
      if (my === mcpEpoch) set((s) => ({ mcp: { ...s.mcp, status: "error", error: String(e), log: mcpAppend(s.mcp.log, "error", String(e)) } }));
    }
  },
  mcpDisconnect: async () => {
    const { mcp } = get();
    mcpEpoch++;
    if (!mcp.connId) {
      if (mcp.status === "connecting") set((s) => ({ mcp: { ...s.mcp, status: "closed" } }));
      return;
    }
    const id = mcp.connId;
    set((s) => ({ mcp: { ...s.mcp, status: "closed", connId: null, log: mcpAppend(s.mcp.log, "info", "Disconnected") } }));
    await api.mcpClose(id).catch(() => {});
  },
  mcpCall: async (method, params) => {
    const { mcp } = get();
    if (mcp.status !== "open" || !mcp.connId) throw new Error("Not connected.");
    try {
      return await api.mcpRequest(mcp.connId, method, params);
    } catch (e) {
      set((s) => ({ mcp: { ...s.mcp, log: mcpAppend(s.mcp.log, "error", `${method}: ${String(e)}`) } }));
      throw e instanceof Error ? e : new Error(String(e));
    }
  },
  mcpRefresh: async () => {
    const caps = (get().mcp.server?.capabilities ?? {}) as Record<string, unknown>;
    // Follow nextCursor pages (up to 20) for each list.
    const all = async <T,>(method: string, key: string): Promise<T[]> => {
      const out: T[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const r = (await get().mcpCall(method, cursor ? { cursor } : {})) as Record<string, unknown>;
        out.push(...((r?.[key] as T[]) ?? []));
        cursor = typeof r?.nextCursor === "string" && r.nextCursor ? r.nextCursor : undefined;
        if (!cursor) break;
      }
      return out;
    };
    const [tools, resources, prompts] = await Promise.all([
      caps.tools ? all<McpTool>("tools/list", "tools").catch(() => []) : Promise.resolve([]),
      caps.resources ? all<McpResource>("resources/list", "resources").catch(() => []) : Promise.resolve([]),
      caps.prompts ? all<McpPrompt>("prompts/list", "prompts").catch(() => []) : Promise.resolve([]),
    ]);
    set((s) => ({ mcp: { ...s.mcp, tools, resources, prompts } }));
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
    // A connection or call belongs to its tab: closing the tab ends it.
    {
      const { rt, mcp, grpc } = get();
      if (grpc.ownerTabId === id && (grpc.status === "calling" || grpc.status === "streaming")) void get().grpcCancel();
      if (mcp.ownerTabId === id && mcp.connId) void get().mcpDisconnect();
      if (rt.ownerTabId === id && rt.connId) void get().rtDisconnect();
    }
    const committed = commitActive();
    const wasActive = id === get().activeTabId;
    const idx = committed.findIndex((t) => t.id === id);
    const remaining = committed.filter((t) => t.id !== id);
    const closing = committed[idx];
    if (closing) {
      closedTabs.push({ ...closing, loading: false });
      if (closedTabs.length > 10) closedTabs.shift();
      set({ closedTabCount: closedTabs.length, closeArmedTabId: null });
    }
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
  requestCloseTab: (id) => {
    const st = get();
    const tab = id === st.activeTabId ? snapshotActive() : st.tabs.find((t) => t.id === id);
    if (!tab) return;
    if (tabIsDirty(tab.name, tab.request, tab.baseline) && st.closeArmedTabId !== id) {
      set({ closeArmedTabId: id });
      if (closeArmTimer) clearTimeout(closeArmTimer);
      closeArmTimer = setTimeout(() => {
        if (get().closeArmedTabId === id) set({ closeArmedTabId: null });
      }, 3000);
      return;
    }
    get().closeTab(id);
  },
  duplicateTab: (id) => {
    const committed = commitActive();
    const idx = committed.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const src = committed[idx];
    const name = src.name.trim() ? `${src.name.trim()} copy` : "";
    const request = structuredClone(src.request);
    // A copy is a new, unsaved request: not linked to the saved/collection item.
    const tab: Tab = { ...freshTab(), name, request, requestMode: src.requestMode, baseline: { name, request } };
    const tabs = [...committed.slice(0, idx + 1), tab, ...committed.slice(idx + 1)];
    set({ tabs, activeTabId: tab.id, ...flatFromTab(tab) });
    persistTabs();
  },
  closeOtherTabs: (keepId) => {
    const committed = commitActive();
    const keep = committed.filter((t) => t.id === keepId || tabIsDirty(t.name, t.request, t.baseline));
    const closing = committed.filter((t) => !keep.includes(t));
    for (const t of closing) {
      bumpToken(t.id);
      closedTabs.push({ ...t, loading: false });
      if (closedTabs.length > 10) closedTabs.shift();
    }
    const kept = keep.length ? keep : [freshTab()];
    const active = kept.find((t) => t.id === keepId) ?? kept.find((t) => t.id === get().activeTabId) ?? kept[0];
    set({ tabs: kept, activeTabId: active.id, ...flatFromTab(active), closedTabCount: closedTabs.length, closeArmedTabId: null });
    persistTabs();
    return keep.filter((t) => t.id !== keepId).length;
  },
  reopenClosedTab: () => {
    const tab = closedTabs.pop();
    if (!tab) return;
    const committed = commitActive();
    const reopened: Tab = committed.some((t) => t.id === tab.id) ? { ...tab, id: crypto.randomUUID() } : tab;
    set({ tabs: [...committed, reopened], activeTabId: reopened.id, ...flatFromTab(reopened), closedTabCount: closedTabs.length });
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
    void get().refreshVault();
    void api
      .getUiPref("autosave")
      .then((v) => set({ autosave: v === "1" }))
      .catch(() => {});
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
              d.requestMode === "ws" || d.requestMode === "sse" || d.requestMode === "socketio" || d.requestMode === "mcp" || d.requestMode === "mqtt" || d.requestMode === "grpc" ? d.requestMode : "http";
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
            const name = typeof d.name === "string" ? d.name : "";
            // Unsaved changes survive a restart: the stored baseline (if any)
            // stays the comparison point; otherwise the tab starts clean.
            const b = d.baseline;
            const baseline =
              b && typeof b === "object" && b.request && typeof b.request === "object"
                ? {
                    name: typeof b.name === "string" ? b.name : "",
                    request: normalizeUrlParams({ ...defaultRequest(), ...b.request, mode }),
                  }
                : { name, request: req };
            return {
              ...freshTab(),
              id: typeof d.id === "string" ? d.id : crypto.randomUUID(),
              name,
              request: req,
              activeId: d.activeId ?? null,
              requestMode: mode,
              collectionSource,
              baseline,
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
                  ((m as Monitor).kind === "collection"
                    ? typeof (m as Monitor).collectionId === "string"
                    : /^https?:\/\//i.test((m as Monitor).url)),
              )
              .map((m: Monitor) => ({
                id: typeof m.id === "string" ? m.id : crypto.randomUUID(),
                kind: m.kind === "collection" ? ("collection" as const) : ("url" as const),
                url: m.kind === "collection" ? "" : m.url,
                collectionId: m.kind === "collection" ? m.collectionId : undefined,
                envId: m.envId === null || typeof m.envId === "string" ? m.envId : undefined,
                notify: m.notify === true,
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
    set({
      activeId: saved.id,
      requestName: saved.name,
      collectionSource: null,
      baseline: { name: saved.name, request },
    });
    persistSoon();
    await get().refreshSaved();
  },

  saveInPlace: async () => {
    const st = get();
    if (st.collectionSource) {
      await st.updateCollectionRequest();
      return true;
    }
    if (st.activeId) {
      await st.saveCurrent(st.requestName);
      return true;
    }
    return false;
  },

  vaultNames: [],
  vaultStorage: "",
  refreshVault: async () => {
    try {
      const v = await api.vaultList();
      set({ vaultNames: v.names, vaultStorage: v.storage });
    } catch {
      /* no vault */
    }
  },
  setVaultSecret: async (name, value) => {
    await api.vaultSet(name, value);
    await get().refreshVault();
  },
  deleteVaultSecret: async (name) => {
    await api.vaultDelete(name);
    await get().refreshVault();
  },

  autosave: false,
  setAutosave: (on) => {
    set({ autosave: on });
    void api.setUiPref("autosave", on ? "1" : null).catch(() => {});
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
    const request = prepareLoaded(item.request);
    openLoaded(
      { name: item.name, request, requestMode: modeOf(item.request), activeId: item.id },
      (t) => t.activeId === item.id,
    );
  },

  loadHistory: (entry) => {
    const request = prepareLoaded(entry.request);
    openLoaded({ name: "", request, requestMode: modeOf(entry.request) });
  },

  loadRequest: (req, name = "") => {
    const request = prepareLoaded(req);
    openLoaded({ name, request, requestMode: modeOf(req) });
  },

  loadCollectionRequest: (source, req) => {
    const request = prepareLoaded(req);
    openLoaded(
      { name: source.itemName, request, requestMode: modeOf(req), collectionSource: source },
      (t) => t.collectionSource?.itemId === source.itemId,
    );
    // A collection with a pinned environment switches to it.
    const col = get().collections.find((c) => c.id === source.collectionId);
    const pinned = col?.pinnedEnvId ? get().envs.find((e) => e.id === col.pinnedEnvId) : undefined;
    if (col && pinned && get().activeEnvId !== pinned.id) {
      void get().setActiveEnvId(pinned.id);
      get().flashNotice(`Switched to the “${pinned.name}” environment (pinned to ${col.name}).`);
    }
  },

  notice: null,
  flashNotice: (text) => {
    set({ notice: text });
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => set({ notice: null }), 5000);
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
    set({ collectionSource: { ...collectionSource, itemName: newName }, baseline: { name: newName, request } });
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
    const col = get().collections.find((c) => c.id === id);
    if (col) await moveToTrash("collection", col.name, col, col.id, col.name, "");
    await api.deleteCollection(id);
    await get().refreshCollections();
  },

  lastTrashed: null,
  clearLastTrashed: () => set({ lastTrashed: null }),
  restoreTrash: async (id) => {
    const e = await api.getTrash(id);
    const obj = JSON.parse(e.payload ?? "null");
    if (!obj || typeof obj !== "object") throw new Error("That item couldn't be read.");
    const freshIds = (it: CollectionItem): CollectionItem => ({ ...it, id: crypto.randomUUID(), children: (it.children ?? []).map(freshIds) });
    const allIds = (items: CollectionItem[], out = new Set<string>()) => {
      for (const it of items) {
        out.add(it.id);
        if (it.children?.length) allIds(it.children, out);
      }
      return out;
    };
    let where = "";
    if (e.kind === "collection") {
      const col = obj as Collection;
      const clash = get().collections.some((c) => c.id === col.id);
      await get().upsertCollection(clash ? { ...col, id: "", name: `${col.name} (restored)` } : col);
    } else if (e.kind === "folder" || e.kind === "request") {
      let item = obj as CollectionItem;
      const col = get().collections.find((c) => c.id === e.collectionId);
      if (!col) {
        const name = `${e.collectionName || "Restored items"} (restored)`;
        await get().upsertCollection({ id: "", name, items: [item], createdAt: 0, updatedAt: 0 });
        where = ` into a new collection “${name}”`;
      } else {
        if (allIds(col.items).has(item.id)) item = freshIds(item);
        let placed = false;
        const insert = (items: CollectionItem[]): CollectionItem[] =>
          items.map((it) => {
            if (it.id === e.parentId && it.kind === "folder") {
              placed = true;
              return { ...it, children: [...(it.children ?? []), item] };
            }
            return it.children?.length ? { ...it, children: insert(it.children) } : it;
          });
        let items = e.parentId ? insert(col.items) : col.items;
        if (!placed) items = [...col.items, item];
        await get().upsertCollection({ ...col, items });
        where = ` to “${col.name}”${e.parentId && !placed ? " (its folder is gone, so at the top level)" : ""}`;
      }
    } else if (e.kind === "environment") {
      const env = obj as SavedEnvironment;
      const clash = get().envs.some((x) => x.id === env.id);
      await get().upsertEnv(clash ? { ...env, id: "", name: `${env.name} (restored)` } : env);
    }
    await api.deleteTrash(id);
    if (get().lastTrashed?.id === id) set({ lastTrashed: null });
    return `Restored “${e.name}”${where}.`;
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

  moveCollectionItem: async (fromCollectionId, itemId, toCollectionId, parentId, beforeId) => {
    const cols = get().collections;
    const src = cols.find((c) => c.id === fromCollectionId);
    const dst = cols.find((c) => c.id === toCollectionId);
    if (!src || !dst || itemId === parentId || itemId === beforeId) return false;
    let moving: CollectionItem | null = null;
    const detach = (items: CollectionItem[]): CollectionItem[] =>
      items
        .filter((it) => {
          if (it.id === itemId) {
            moving = it;
            return false;
          }
          return true;
        })
        .map((it) => (it.children?.length ? { ...it, children: detach(it.children) } : it));
    const srcItems = detach(src.items);
    const item = moving as CollectionItem | null;
    if (!item) return false;
    // A folder can't go inside itself.
    const contains = (list: CollectionItem[], id: string): boolean =>
      list.some((x) => x.id === id || (x.children?.length ? contains(x.children, id) : false));
    if (parentId && contains(item.children ?? [], parentId)) return false;
    const place = (list: CollectionItem[]) => {
      const out = list.slice();
      const at = beforeId ? out.findIndex((x) => x.id === beforeId) : -1;
      out.splice(at >= 0 ? at : out.length, 0, item);
      return out;
    };
    let placed = false;
    const insert = (items: CollectionItem[]): CollectionItem[] => {
      if (parentId === null) {
        placed = true;
        return place(items);
      }
      return items.map((it) => {
        if (it.id === parentId && it.kind === "folder") {
          placed = true;
          return { ...it, children: place(it.children ?? []) };
        }
        return it.children?.length ? { ...it, children: insert(it.children) } : it;
      });
    };
    if (fromCollectionId === toCollectionId) {
      const items = insert(srcItems);
      if (!placed) return false;
      await get().upsertCollection({ ...src, items });
    } else {
      const items = insert(dst.items);
      if (!placed) return false;
      await get().upsertCollection({ ...dst, items });
      await get().upsertCollection({ ...src, items: srcItems });
      // Tabs editing a moved request follow it to its new collection.
      const relink = (cs: CollectionSource | null): CollectionSource | null =>
        cs && cs.collectionId === fromCollectionId && (cs.itemId === itemId || contains(item.children ?? [], cs.itemId))
          ? { ...cs, collectionId: toCollectionId, collectionName: dst.name }
          : cs;
      set({
        collectionSource: relink(get().collectionSource),
        tabs: get().tabs.map((t) => ({ ...t, collectionSource: relink(t.collectionSource) })),
      });
    }
    return true;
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
      baseline: { name: clean, request: get().request },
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
    let removed: CollectionItem | null = null;
    let parentId = "";
    const walk = (items: CollectionItem[], parent: string): CollectionItem[] =>
      items
        .filter((it) => {
          if (it.id === itemId) {
            removed = it;
            parentId = parent;
            return false;
          }
          return true;
        })
        .map((it) => (it.children?.length ? { ...it, children: walk(it.children, it.id) } : it));
    const items = walk(col.items, "");
    if (!removed) return;
    const gone = removed as CollectionItem;
    await moveToTrash(gone.kind === "folder" ? "folder" : "request", gone.name, gone, col.id, col.name, parentId);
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
      // HAR and Insomnia exports are recognised by shape; anything else is
      // read as Postman (collection, environment, globals or data dump).
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        continue; // skip invalid files
      }
      if (looksLikeHar(data)) {
        const { collection, requestCount } = parseHar(text);
        await api.saveCollection(collection);
        collections++;
        requests += requestCount;
        continue;
      }
      if (looksLikeInsomnia(data)) {
        const ins = parseInsomnia(text);
        for (const c of ins.collections) {
          await api.saveCollection(c);
          collections++;
        }
        for (const e of ins.environments) {
          await api.saveEnv(e);
          environments++;
        }
        requests += ins.requestCount;
        continue;
      }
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
        "Nothing to import. Pulse reads Postman (v2.0/v2.1 collections, environments, globals, data dumps), Insomnia v4 exports and HAR files.",
      );
    }
    return { collections, requests, environments, globals };
  },

  importWsdl: async (texts, urlHint) => {
    let collections = 0;
    let requests = 0;
    const errors: string[] = [];
    for (const text of texts) {
      try {
        const { collection, requestCount } = parseWsdlCollection(text, urlHint);
        await api.saveCollection(collection);
        collections++;
        requests += requestCount;
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
    await get().refreshCollections();
    if (collections === 0) throw new Error(errors[0] ?? "No WSDL found in the input.");
    return { collections, requests, environments: 0 };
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
    const env = get().envs.find((e) => e.id === id);
    if (env) await moveToTrash("environment", env.name, env, "", "", "");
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
    if (m !== get().requestMode && get().mcp.connId) void get().mcpDisconnect();
    if (m !== get().requestMode && (get().grpc.status === "calling" || get().grpc.status === "streaming")) void get().grpcCancel();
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
    if (mode !== "ws" && mode !== "sse" && mode !== "socketio" && mode !== "mqtt") return;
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
        protocol: mode === "ws" ? "WebSocket" : mode === "socketio" ? "Socket.IO" : mode === "mqtt" ? "MQTT" : "SSE",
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

    if (mode === "mqtt") {
      const mq = new api.Channel<api.MqttEvent>();
      mq.onmessage = (ev) => {
        if (myEpoch !== rtEpoch) return;
        if (ev.kind === "open") {
          set((s) => ({ rt: { ...s.rt, status: "open", messages: appendMsg(s.rt.messages, "system", `Connected to ${ev.broker}${ev.sessionPresent ? " (session resumed)" : ""}`) } }));
        } else if (ev.kind === "message") {
          set((s) => ({
            rt: {
              ...s.rt,
              messages: appendMsg(s.rt.messages, ev.direction, ev.payload, { bytes: ev.bytes, binary: ev.base64 !== undefined, base64: ev.base64, topic: ev.topic, qos: ev.qos, retain: ev.retain }),
            },
          }));
        } else handleStreamEvent(ev);
      };
      const o = request.mqtt ?? {};
      try {
        const id = await api.mqttConnect(request, vars, { clientId: o.clientId ?? "", username: "", password: "", keepAliveSecs: o.keepAliveSecs || 60, cleanSession: !o.persistentSession, subscriptions: (o.subscriptions ?? []).filter((t) => t.topic.trim()) }, mq);
        if (myEpoch === rtEpoch) set((s) => ({ rt: { ...s.rt, connId: id } }));
        else api.mqttDisconnect(id).catch(() => {});
      } catch (e) {
        if (myEpoch === rtEpoch) set((s) => ({ rt: { ...s.rt, status: "error", error: String(e), messages: appendMsg(s.rt.messages, "error", String(e)) } }));
      }
      return;
    }

    try {
      const id =
        mode === "ws" || mode === "socketio"
          ? await api.wsConnect({ ...request, mode }, vars, channel)
          : await api.sseConnect(request, vars, channel);
      // Only adopt the id if we're still the current attempt.
      if (myEpoch === rtEpoch) set((s) => ({ rt: { ...s.rt, connId: id } }));
      else {
        // Superseded while connecting — close the now-orphaned connection.
        if (mode !== "sse") api.wsClose(id).catch(() => {});
        else api.sseClose(id).catch(() => {});
      }
    } catch (e) {
      if (myEpoch === rtEpoch) set((s) => ({ rt: { ...s.rt, status: "error", error: String(e) } }));
    }
  },

  rtSend: async (text: string, binary = false) => {
    const { rt } = get();
    if (rt.status !== "open" || !rt.connId) return;
    if (rt.ownerTabId !== get().activeTabId) return; // not this tab's connection
    if (get().requestMode === "sse" || get().requestMode === "http") return; // SSE is receive-only
    try {
      await api.wsSend(rt.connId, text, binary);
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
      else if (rt.protocol === "MQTT") await api.mqttDisconnect(id);
      else await api.wsClose(id);
    } catch {
      /* already gone */
    }
  },

  rtClear: () => set((s) => ({ rt: { ...s.rt, messages: [] } })),

  mqttAction: async (action) => {
    const { rt } = get();
    if (rt.protocol !== "MQTT" || rt.status !== "open" || !rt.connId || rt.ownerTabId !== get().activeTabId) return;
    try {
      if (action.kind === "subscribe") await api.mqttSubscribe(rt.connId, action.topic, action.qos);
      else if (action.kind === "unsubscribe") await api.mqttUnsubscribe(rt.connId, action.topic);
      else await api.mqttPublish(rt.connId, action.topic, action.payload, action.qos, action.retain, action.base64);
    } catch (e) {
      set((s) => ({ rt: { ...s.rt, messages: appendMsg(s.rt.messages, "error", String(e)) } }));
    }
  },
  };
});
