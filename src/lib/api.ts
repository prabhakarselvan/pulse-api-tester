// Thin wrappers around the Tauri `invoke` boundary. Argument names must match
// the Rust command parameter identifiers in `src-tauri/src/commands.rs`.

import { invoke, Channel } from "@tauri-apps/api/core";
import type {
  Auth,
  Collection,
  HistoryEntry,
  HttpRequest,
  HttpResponse,
  KeyValue,
  NetworkInfo,
  SavedEnvironment,
  SavedRequest,
  Timings,
} from "./types";
import { injectDynamicVars } from "./dynamic";

export interface OAuthTokenResult {
  accessToken: string;
  tokenType: string;
  expiresIn: number | null;
  scope: string;
  refreshToken: string;
  idToken: string;
  status: number;
  error: string | null;
  raw: string;
}

/** Fetch an OAuth 2.0 access token from the token endpoint configured in `auth`. */
export const oauth2Token = (
  auth: Auth,
  variables?: Record<string, string>,
  grant?: string,
  extra?: Record<string, string>,
) => invoke<OAuthTokenResult>("oauth2_token", { auth, variables, grant: grant ?? null, extra: extra ?? null });
/** Open the authorization page and wait for the loopback redirect (query params). */
export const oauth2BrowserAuthorize = (authorizeUrl: string, redirectUri: string, timeoutSecs?: number) =>
  invoke<Record<string, string>>("oauth2_browser_authorize", { authorizeUrl, redirectUri, timeoutSecs: timeoutSecs ?? null });

export const sendRequest = (
  request: HttpRequest,
  variables?: Record<string, string>,
  historyRequest?: HttpRequest,
) =>
  invoke<HttpResponse>("send_request", {
    request,
    variables: injectDynamicVars(request, variables),
    historyRequest,
  });

export const probeRequest = (
  request: HttpRequest,
  variables?: Record<string, string>,
) =>
  invoke<HttpResponse>("probe_request", {
    request,
    variables: injectDynamicVars(request, variables),
  });

export const saveRequest = (item: SavedRequest) =>
  invoke<SavedRequest>("save_request", { item });

export const listSaved = () => invoke<SavedRequest[]>("list_saved");

export const deleteSaved = (id: string) => invoke<void>("delete_saved", { id });

export const listHistory = (limit = 100) =>
  invoke<HistoryEntry[]>("list_history", { limit });

export const clearHistory = () => invoke<void>("clear_history");

export const newId = () => invoke<string>("new_id");

// Environments
export const listEnvs = () => invoke<SavedEnvironment[]>("list_envs");
export const saveEnv = (item: SavedEnvironment) =>
  invoke<SavedEnvironment>("save_env", { item });
export const deleteEnv = (id: string) => invoke<void>("delete_env", { id });
export const getActiveEnv = () => invoke<string | null>("get_active_env");
export const setActiveEnv = (id: string | null) =>
  invoke<void>("set_active_env", { id });

// Global variables (independent of the active environment)
export const getGlobals = () => invoke<KeyValue[]>("get_globals");
export const setGlobals = (variables: KeyValue[]) => invoke<void>("set_globals", { variables });

// Collections
export const listCollections = () => invoke<Collection[]>("list_collections");
export const saveCollection = (item: Collection) =>
  invoke<Collection>("save_collection", { item });
export const deleteCollection = (id: string) =>
  invoke<void>("delete_collection", { id });
export const readTextFile = (path: string) =>
  invoke<string>("read_text_file", { path });
export const writeFile = (path: string, contents: string, base64 = false) =>
  invoke<void>("write_file", { path, contents, base64 });

export const geoLookup = (ip: string) => invoke<string>("geo_lookup", { ip });

// Cookie jar
export interface Cookie {
  domain: string;
  path: string;
  name: string;
  value: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string;
  hostOnly: boolean;
  expires: number | null;
}
export const listCookies = () => invoke<Cookie[]>("list_cookies");
export const clearCookies = () => invoke<void>("clear_cookies");
export const deleteCookie = (domain: string, path: string, name: string) =>
  invoke<void>("delete_cookie", { domain, path, name });
/** Cookies a request to `url` would send. */
export const cookiesForUrl = (url: string) => invoke<Cookie[]>("cookies_for_url", { url });
/** Store `setCookie` (Set-Cookie syntax) as if `url` had returned it. */
export const setCookie = (url: string, setCookie: string) => invoke<void>("set_cookie", { url, setCookie });
/** Remove the cookies sent to `url` (only `name` when given); returns how many. */
export const removeCookiesForUrl = (url: string, name?: string) =>
  invoke<number>("remove_cookies_for_url", { url, name: name ?? null });
export const cookiesEnabled = () => invoke<boolean>("cookies_enabled");
/** Open an http(s)/mailto link in the default browser / mail app. */
export const openExternal = (url: string) => invoke<void>("open_external", { url });
export interface HostCert {
  host: string;
  certPem: string;
  keyPem: string;
}
/** App-wide network settings (Settings dialog). */
export interface NetSettings {
  caPem: string;
  clientCerts: HostCert[];
  /** "" (none) | "system" | "custom" */
  proxyMode: string;
  proxyUrl: string;
  proxyBypass: string;
  /** null = default (100 MB); 0 = no limit. */
  maxResponseMb: number | null;
}
export const getNetSettings = () => invoke<NetSettings>("get_net_settings");
export const setNetSettings = (settings: NetSettings) => invoke<void>("set_net_settings", { settings });
/** The proxy "Use the system proxy" resolves to: { https?, http?, bypass? }. */
export const detectSystemProxy = () => invoke<Record<string, string>>("detect_system_proxy");
export interface MockHit {
  at: number;
  method: string;
  path: string;
  status: number;
  example: string;
}
export interface MockStatus {
  running: boolean;
  port: number;
  routes: number;
  hits: MockHit[];
}
/** Start the local mock server (127.0.0.1 only); returns its base URL. */
export const mockStart = (port: number, routes: import("./mockRoutes").MockRoute[]) => invoke<string>("mock_start", { port, routes });
export const mockStop = () => invoke<void>("mock_stop");
export const mockStatus = () => invoke<MockStatus>("mock_status");
/** One load-test request: status, network-measured time and size; no body. */
export interface PerfResult {
  status: number;
  ms: number;
  bytes: number;
  error: string | null;
}
export const perfRequest = (request: HttpRequest, variables?: Record<string, string>) =>
  invoke<PerfResult>("perf_request", { request, variables: variables ?? null });
/** A deleted collection / folder / request / environment kept for 30 days. */
export interface TrashEntry {
  id: string;
  kind: "collection" | "folder" | "request" | "environment";
  name: string;
  collectionId: string;
  collectionName: string;
  parentId: string;
  /** JSON of the deleted object (only from getTrash). */
  payload?: string;
  deletedAt: number;
  size: number;
}
export const trashPut = (entry: Omit<TrashEntry, "id" | "deletedAt" | "size">) => invoke<string>("trash_put", { entry });
export const listTrash = () => invoke<TrashEntry[]>("list_trash");
export const getTrash = (id: string) => invoke<TrashEntry>("get_trash", { id });
/** Delete one entry for good, or empty the trash (no id). */
export const deleteTrash = (id?: string) => invoke<number>("delete_trash", { id: id ?? null });
export type MqttEvent =
  | { kind: "open"; broker: string; sessionPresent: boolean }
  | { kind: "message"; direction: "sent" | "received"; topic: string; payload: string; base64?: string; bytes: number; qos: number; retain: boolean }
  | { kind: "info"; message: string }
  | { kind: "error"; message: string }
  | { kind: "closed"; reason: string };
export interface MqttConnectOptions {
  clientId: string;
  username: string;
  password: string;
  keepAliveSecs: number;
  cleanSession: boolean;
  subscriptions: { topic: string; qos: number }[];
}
export const mqttConnect = (request: HttpRequest, variables: Record<string, string>, options: MqttConnectOptions, onEvent: Channel<MqttEvent>) =>
  invoke<string>("mqtt_connect", { request, variables: injectDynamicVars(request, variables), options, onEvent });
export const mqttSubscribe = (id: string, topic: string, qos: number) => invoke<void>("mqtt_subscribe", { id, topic, qos });
export const mqttUnsubscribe = (id: string, topic: string) => invoke<void>("mqtt_unsubscribe", { id, topic });
export const mqttPublish = (id: string, topic: string, payload: string, qos: number, retain: boolean, base64 = false) =>
  invoke<void>("mqtt_publish", { id, topic, payload, qos, retain, base64 });
export const mqttDisconnect = (id: string) => invoke<void>("mqtt_disconnect", { id });
export type McpEvent =
  | { kind: "message"; direction: "sent" | "received"; text: string }
  | { kind: "log"; stream: string; text: string }
  | { kind: "closed"; reason: string };
/** Connect to an MCP server and run the initialize handshake. */
export const mcpConnect = (request: HttpRequest, variables: Record<string, string>, transport: "http" | "stdio", env: KeyValue[], onEvent: Channel<McpEvent>) =>
  invoke<{ id: string; server: Record<string, unknown> }>("mcp_connect", { request, variables: injectDynamicVars(request, variables), transport, env, onEvent });
export const mcpRequest = (id: string, method: string, params?: unknown) => invoke<unknown>("mcp_request", { id, method, params: params ?? null });
export const mcpClose = (id: string) => invoke<void>("mcp_close", { id });

// gRPC: messages cross as base64 protobuf; the UI encodes/decodes them.
export type GrpcEvent =
  | { kind: "open"; httpVersion: string; remoteAddr: string; tls: boolean; ms: number }
  | { kind: "headers"; metadata: [string, string][] }
  | { kind: "message"; data: string; size: number; ms: number }
  | { kind: "end"; code: number; status: string; message: string; trailers: [string, string][]; ms: number };
/** One call that sends every message, half-closes, and collects the replies. */
export const grpcCall = (request: HttpRequest, variables: Record<string, string>, path: string, messages: string[]) =>
  invoke<{ events: GrpcEvent[] }>("grpc_call", { request, variables: injectDynamicVars(request, variables), path, messages });
export const grpcStart = (request: HttpRequest, variables: Record<string, string>, path: string, deadlineMs: number | null, onEvent: Channel<GrpcEvent>) =>
  invoke<string>("grpc_start", { request, variables: injectDynamicVars(request, variables), path, deadlineMs, onEvent });
export const grpcSend = (id: string, data: string) => invoke<void>("grpc_send", { id, data });
export const grpcEnd = (id: string) => invoke<void>("grpc_end", { id });
export const grpcCancel = (id: string) => invoke<void>("grpc_cancel", { id });
/** Resolve {{variables}} (environment, dynamic, vault) in text, as a send would. */
export const resolveText = (text: string, variables: Record<string, string>) =>
  invoke<string>("resolve_text", { text, variables: injectDynamicVars(text, variables) });
/** Vault: secret names (values stay in the Keychain). */
export const vaultList = () => invoke<{ names: string[]; storage: string }>("vault_list");
export const vaultSet = (name: string, value: string) => invoke<void>("vault_set", { name, value });
/** Reveal one value. */
export const vaultGet = (name: string) => invoke<string>("vault_get", { name });
export const vaultDelete = (name: string) => invoke<void>("vault_delete", { name });
/** A system notification (macOS Notification Center). */
export const notify = (title: string, body: string) => invoke<void>("notify", { title, body });
/** Small UI preferences kept in the app database (namespaced on the backend). */
export const getUiPref = (key: string) => invoke<string | null>("get_ui_pref", { key });
export const setUiPref = (key: string, value: string | null) => invoke<void>("set_ui_pref", { key, value });
/** Headers Pulse adds to every HTTP request that doesn't set them. */
export const defaultRequestHeaders = () => invoke<KeyValue[]>("default_request_headers");
/** Store a rendered pm.visualizer page; returns the id it is served under. */
export const setVisualization = (html: string) => invoke<string>("set_visualization", { html });
/** Store a PDF body (base64) for the Preview tab; returns its pulseviz id. */
export const setPdfPreview = (base64: string) => invoke<string>("set_pdf_preview", { base64 });
export const setCookiesEnabled = (enabled: boolean) =>
  invoke<void>("set_cookies_enabled", { enabled });

export const fetchWsdl = (url: string) => invoke<string>("fetch_wsdl", { url });

// Generic GET-as-text (the fetch_wsdl command is a plain HTTP GET returning the
// body); reused to fetch OpenAPI specs from a URL.
export const fetchText = (url: string) => invoke<string>("fetch_wsdl", { url });

// Realtime: WebSocket + SSE streaming over a Tauri Channel.
export type StreamEvent =
  | {
      kind: "open";
      protocol: string;
      status: number | null;
      timings: Timings;
      network: NetworkInfo;
    }
  | { kind: "message"; direction: "sent" | "received"; data: string; bytes: number; binary: boolean; base64?: string }
  | { kind: "info"; message: string }
  | { kind: "error"; message: string }
  | { kind: "closed"; reason: string };

export { Channel };

// `variables` resolve {{vars}} in the URL, params, headers and auth — the same
// substitution an HTTP send gets.
export const wsConnect = (
  request: HttpRequest,
  variables: Record<string, string>,
  onEvent: Channel<StreamEvent>,
) => invoke<string>("ws_connect", { request, variables: injectDynamicVars(request, variables), onEvent });
/** Send a text frame, or with `binary` the base64 bytes in `text` as a binary frame. */
export const wsSend = (id: string, text: string, binary = false) => invoke<void>("ws_send", { id, text, binary });
export const wsClose = (id: string) => invoke<void>("ws_close", { id });
export const sseConnect = (
  request: HttpRequest,
  variables: Record<string, string>,
  onEvent: Channel<StreamEvent>,
) => invoke<string>("sse_connect", { request, variables: injectDynamicVars(request, variables), onEvent });
export const sseClose = (id: string) => invoke<void>("sse_close", { id });
