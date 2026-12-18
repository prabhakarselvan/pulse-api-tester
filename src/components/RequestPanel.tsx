import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, ClipboardPaste, Code2, FilePlus, Radio, Save, Send } from "lucide-react";
import { kvMap, tabIsDirty, useStore, type BuilderTab } from "../store";
import { paramsFromUrl, syncPathVariables, urlFromParams } from "../lib/urlParams";
import type { Auth, CollectionItem, KeyValue, SavedEnvironment } from "../lib/types";
import { methodColor, type BodyLang } from "../lib/format";
import { GENERATORS as ALL_GENERATORS, GRPC_GENERATORS, parseCurl, parseGrpcurl } from "../lib/codegen";
import { useMcpConnect } from "./McpPanel";
import { GrpcDefinitionTab, GrpcMessageTab, GrpcMethodPicker, GrpcTlsToggle } from "./GrpcRequest";
import { DEFAULT_REDIRECT, obtainToken, refreshIfExpired, tokenFields } from "../lib/oauth";
import { inheritedAuthSource } from "../lib/authResolve";
import { DYNAMIC_VARS, undefinedVars } from "../lib/vars";
import { VarAutocomplete } from "./VarAutocomplete";
import { BodyEditor } from "./BodyEditor";
import { CodeEditor } from "./CodeEditor";
import { ScriptsTab } from "./ScriptsTab";
import { AutoHeaders } from "./AutoHeaders";
import { HeaderPresets } from "./HeaderPresets";
import { DocsEditor } from "./Docs";
import { AsapEditor, AwsPlacement, EdgeGridEditor, HawkEditor, JwtEditor, OAuth1Editor } from "./SignedAuthEditors";
import {
  BodyPortal,
  Button,
  KeyValueEditor,
  Panel,
  Segmented,
  Select,
  Spinner,
  TextInput,
  cx,
  type SegOption,
} from "./ui";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

export function RequestPanel() {
  const request = useStore((s) => s.request);
  const patch = useStore((s) => s.patch);
  const setRequest = useStore((s) => s.setRequest);
  const [curlNote, setCurlNote] = useState<string | null>(null);
  const notice = useStore((s) => s.notice);
  const send = useStore((s) => s.send);
  const loading = useStore((s) => s.loading);
  const builderTab = useStore((s) => s.builderTab);
  const setBuilderTab = useStore((s) => s.setBuilderTab);
  const newRequest = useStore((s) => s.newRequest);
  const requestName = useStore((s) => s.requestName);
  const setRequestName = useStore((s) => s.setRequestName);
  const requestMode = useStore((s) => s.requestMode);
  const setRequestMode = useStore((s) => s.setRequestMode);
  const collectionSource = useStore((s) => s.collectionSource);
  const rtConnect = useStore((s) => s.rtConnect);
  const rtDisconnect = useStore((s) => s.rtDisconnect);
  const rtStatus = useStore((s) => s.rt.status);
  // Only treat the (single, global) realtime connection as this tab's when it owns it.
  const rtOwned = useStore((s) => s.rt.ownerTabId === s.activeTabId);
  const activeTabId = useStore((s) => s.activeTabId);
  const isHttp = requestMode === "http";
  const rtLive = rtOwned && (rtStatus === "open" || rtStatus === "connecting");

  // Which `{{variables}}` in this request won't resolve on send — so the user
  // isn't surprised by a literal `{{baseUrl}}` going out over the wire.
  const envs = useStore((s) => s.envs);
  const activeEnvId = useStore((s) => s.activeEnvId);
  const scriptVars = useStore((s) => s.scriptVars);
  const globals = useStore((s) => s.globals);
  const collections = useStore((s) => s.collections);
  const activeEnv = envs.find((e) => e.id === activeEnvId);
  const sourceCollection = collectionSource
    ? collections.find((c) => c.id === collectionSource.collectionId)
    : undefined;
  // Everything a {{name}} can resolve to here: globals < collection <
  // environment (or the session scope when no environment is selected).
  const vaultNames = useStore((s) => s.vaultNames);
  const varMap = useMemo(
    () => ({
      ...kvMap(globals),
      ...kvMap(sourceCollection?.variables),
      ...(activeEnv ? kvMap(activeEnv.variables) : scriptVars),
      // {{vault:name}} resolves from the Keychain at send time.
      ...Object.fromEntries(vaultNames.map((n) => [`vault:${n}`, "••••"])),
    }),
    [globals, sourceCollection, activeEnv, scriptVars, vaultNames],
  );
  const undef = useMemo(() => undefinedVars(request, varMap), [request, varMap]);
  // Names offered by the URL `{{…}}` autocomplete: env/script vars + dynamics.
  const varSuggestions = useMemo(() => {
    const names = new Set<string>(Object.keys(varMap));
    for (const d of DYNAMIC_VARS) names.add(d);
    return [...names].sort();
  }, [varMap]);

  const modeOptions: SegOption<typeof requestMode>[] = [
    { value: "http", label: "HTTP" },
    { value: "grpc", label: "gRPC" },
    { value: "ws", label: "WebSocket" },
    { value: "sse", label: "SSE" },
    { value: "socketio", label: "Socket.IO" },
    { value: "mqtt", label: "MQTT" },
    { value: "mcp", label: "MCP" },
  ];

  const isMcp = requestMode === "mcp";
  const mcpStdio = isMcp && request.mcp?.transport === "stdio";
  const mcpStatus = useStore((s) => (s.mcp.ownerTabId === s.activeTabId ? s.mcp.status : "idle"));
  const mcpDisconnect = useStore((s) => s.mcpDisconnect);
  const mcpLive = mcpStatus === "open" || mcpStatus === "connecting";
  const { connect: mcpConnect, dialog: mcpDialog } = useMcpConnect();
  const mcpConnectRef = useRef(mcpConnect);
  mcpConnectRef.current = mcpConnect;
  useEffect(() => {
    const go = () => void mcpConnectRef.current();
    window.addEventListener("pulse:mcp-connect", go);
    return () => window.removeEventListener("pulse:mcp-connect", go);
  }, []);

  const isGrpc = requestMode === "grpc";
  const grpcStatus = useStore((s) => (s.grpc.ownerTabId === s.activeTabId ? s.grpc.status : "idle"));
  const grpcInvoke = useStore((s) => s.grpcInvoke);
  const grpcCancel = useStore((s) => s.grpcCancel);
  const grpcLive = grpcStatus === "calling" || grpcStatus === "streaming";

  const primaryAction = () => {
    if (isHttp) return send();
    if (isGrpc) return grpcLive ? void grpcCancel() : void grpcInvoke();
    if (isMcp) return mcpLive ? void mcpDisconnect() : void mcpConnect();
    return rtLive ? rtDisconnect() : rtConnect();
  };

  const enabledParams = request.queryParams.filter((p) => p.enabled && p.key).length;
  const enabledHeaders = request.headers.filter((h) => h.enabled && h.key).length;

  const grpcTabs: SegOption<BuilderTab>[] = [
    { value: "message", label: "Message" },
    { value: "headers", label: "Metadata", badge: enabledHeaders || undefined },
    { value: "auth", label: "Auth", badge: request.auth.kind !== "none" ? "•" : undefined },
    { value: "definition", label: "Definition", badge: request.grpc?.source === "proto" ? (request.grpc.protoFiles?.length || undefined) : undefined },
    { value: "network", label: "Network", badge: request.proxyUrl.trim() || request.clientCertPem.trim() ? "•" : undefined },
    { value: "docs", label: "Docs", badge: request.description?.trim() ? "•" : undefined },
  ];
  // Each protocol shows its own tabs; a tab the protocol lacks falls back to its first.
  const tab: BuilderTab = isGrpc
    ? grpcTabs.some((t) => t.value === builderTab)
      ? builderTab
      : "message"
    : builderTab === "message" || builderTab === "definition"
      ? "params"
      : builderTab;
  const tabs: SegOption<BuilderTab>[] = isGrpc ? grpcTabs : [
    { value: "params", label: "Params", badge: enabledParams || undefined },
    mcpStdio
      ? { value: "headers", label: "Env", badge: (request.mcp?.env ?? []).filter((e) => e.enabled && e.key).length || undefined }
      : { value: "headers", label: "Headers", badge: enabledHeaders || undefined },
    {
      value: "auth",
      label: "Auth",
      badge: request.auth.kind !== "none" ? "•" : undefined,
    },
    {
      value: "body",
      label: "Body",
      badge: request.body.mode !== "none" ? "•" : undefined,
    },
    {
      value: "scripts",
      label: "Scripts",
      badge:
        request.preRequestScript.trim() || request.postResponseScript.trim() ? "•" : undefined,
    },
    {
      value: "network",
      label: "Network",
      badge:
        request.proxyUrl.trim() || request.clientCertPem.trim() || request.unixSocket?.trim() ? "•" : undefined,
    },
    { value: "docs", label: "Docs", badge: request.description?.trim() ? "•" : undefined },
  ];

  return (
    <div className="flex h-full flex-col gap-3 p-3">
      {/* Request name (shown above the endpoint toolbar) */}
      <div className="flex items-center gap-2">
        <input
          value={requestName}
          onChange={(e) => setRequestName(e.target.value)}
          placeholder="Untitled request"
          spellCheck={false}
          className="no-drag min-w-0 flex-1 bg-transparent px-1 text-sm font-semibold text-slate-800 outline-none placeholder:font-normal placeholder:text-slate-400 dark:text-slate-100 dark:placeholder:text-slate-500"
        />
        {collectionSource && (
          <span
            className="shrink-0 truncate rounded bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-500"
            title={`Linked to ${collectionSource.collectionName} — Save updates this request in the collection`}
          >
            ↩ {collectionSource.collectionName}
          </span>
        )}
        {/* Secondary actions live here (not on the URL row) so the URL field can
            use the full width — it's the most-used control. */}
        <div className="flex shrink-0 items-center gap-1">
          <Button variant="subtle" onClick={newRequest} title="New request">
            <FilePlus size={15} />
          </Button>
          <SaveControl />
          <ImportCurlControl />
          <CopyAsControl />
        </div>
      </div>

      {/* Protocol mode */}
      <Segmented options={modeOptions} value={requestMode} onChange={setRequestMode} compact />

      {/* Method + URL + Send/Connect */}
      <div className="flex items-stretch gap-2">
        <div className="flex flex-1 items-stretch overflow-hidden rounded-lg border border-slate-200 bg-white focus-within:border-indigo-400 focus-within:ring-2 focus-within:ring-indigo-500/20 dark:border-white/10 dark:bg-white/[0.03]">
          {/* HTTP and SSE choose a method (many event streams are POST);
              a WebSocket handshake is always GET, so it shows a label. */}
          {isMcp && (
            <select
              value={mcpStdio ? "stdio" : "http"}
              onChange={(e) => patch({ mcp: { ...request.mcp, transport: e.target.value as "http" | "stdio" } })}
              disabled={mcpLive}
              aria-label="MCP transport"
              title="HTTP: a Streamable HTTP endpoint. STDIO: a local program Pulse starts."
              className="no-drag border-r border-slate-200 bg-transparent px-2 text-xs font-bold uppercase text-indigo-500 outline-none dark:border-white/10"
            >
              <option value="http">HTTP</option>
              <option value="stdio">STDIO</option>
            </select>
          )}
          {isGrpc && <GrpcTlsToggle />}
          {requestMode !== "ws" && requestMode !== "socketio" && requestMode !== "mqtt" && !isMcp && !isGrpc && (
            <MethodPicker
              value={request.method}
              onChange={(method) => patch({ method })}
              title={requestMode === "sse" ? "Method for the event-stream request" : undefined}
            />
          )}
          {(requestMode === "ws" || requestMode === "socketio" || requestMode === "mqtt") && (
            <span className="flex items-center border-r border-slate-200 px-3 text-xs font-bold uppercase text-indigo-500 dark:border-white/10">
              {requestMode === "ws" ? "ws" : requestMode === "mqtt" ? "mqtt" : "io"}
            </span>
          )}
          <VarAutocomplete
            value={request.url}
            // The URL text stays exactly as typed; the Params table and path
            // variables follow it (Postman-style two-way sync).
            onValueChange={(url) =>
              patch({
                url,
                queryParams: paramsFromUrl(url, request.queryParams),
                pathVariables: syncPathVariables(url, request.pathVariables),
              })
            }
            onEnter={primaryAction}
            // Pasting a cURL command fills in the whole request (like Postman).
            onPasteText={(text) => {
              if (/^\s*grpcurl\s/i.test(text)) {
                const g = parseGrpcurl(text);
                if (!g) return false;
                setRequest(g);
                if (requestMode !== "grpc") setRequestMode("grpc");
                setCurlNote(`Imported from grpcurl: ${g.grpc?.method || "pick a method"} with ${g.headers.length} metadata entr${g.headers.length === 1 ? "y" : "ies"}${g.grpc?.message ? " and a message" : ""}.`);
                setTimeout(() => setCurlNote(null), 4000);
                return true;
              }
              if (!/^\s*curl\s/i.test(text)) return false;
              const parsed = parseCurl(text);
              if (!parsed) return false;
              setRequest({ ...parsed, mode: requestMode === "http" ? parsed.mode : "http" });
              if (requestMode !== "http") setRequestMode("http");
              setCurlNote(`Imported from cURL: ${parsed.method} with ${parsed.headers.length} header${parsed.headers.length === 1 ? "" : "s"}${parsed.body.mode !== "none" ? " and a body" : ""}.`);
              setTimeout(() => setCurlNote(null), 4000);
              return true;
            }}
            suggestions={varSuggestions}
            placeholder={
              requestMode === "ws"
                ? "wss://echo.websocket.org"
                : requestMode === "mqtt"
                  ? "mqtt://test.mosquitto.org:1883"
                  : isGrpc
                  ? "localhost:50051 or grpcs://api.example.com"
                  : isMcp
                  ? mcpStdio
                    ? "npx -y @modelcontextprotocol/server-everything"
                    : "https://mcp.example.com/mcp"
                  : requestMode === "socketio"
                  ? "http://localhost:3000 (add /namespace to join one)"
                  : requestMode === "sse"
                  ? "https://api.example.com/events"
                  : "https://api.example.com/endpoint"
            }
            className="no-drag w-full bg-transparent px-3 py-2 font-mono text-sm text-slate-800 outline-none placeholder:text-slate-400 dark:text-slate-100 dark:placeholder:text-slate-500"
            spellCheck={false}
            ariaLabel="Request URL"
          />
          {isGrpc && <GrpcMethodPicker />}
        </div>
        {isGrpc ? (
          <Button variant={grpcLive ? "subtle" : "primary"} onClick={() => primaryAction()} className="px-5" title={grpcLive ? "Stop the call" : "Call the method (⌘↵)"}>
            {grpcStatus === "calling" ? (
              <>
                <Spinner className="h-4 w-4" /> Cancel
              </>
            ) : grpcLive ? (
              <>Cancel</>
            ) : (
              <>
                <Send size={15} /> Invoke
              </>
            )}
          </Button>
        ) : isMcp ? (
          <Button variant={mcpLive ? "subtle" : "primary"} onClick={() => primaryAction()} className="px-5">
            {mcpStatus === "connecting" ? (
              <>
                <Spinner className="h-4 w-4" /> Connecting
              </>
            ) : mcpLive ? (
              <>
                <Radio size={15} /> Disconnect
              </>
            ) : (
              <>
                <Radio size={15} /> Connect
              </>
            )}
          </Button>
        ) : isHttp ? (
          <Button variant="primary" onClick={() => send()} disabled={loading} className="px-5">
            {loading ? (
              <Spinner className="h-4 w-4" />
            ) : (
              <>
                <Send size={15} /> Send
              </>
            )}
          </Button>
        ) : (
          <Button
            variant={rtLive ? "subtle" : "primary"}
            onClick={() => primaryAction()}
            className="px-5"
          >
            {rtLive && rtStatus === "connecting" ? (
              <>
                <Spinner className="h-4 w-4" /> Connecting
              </>
            ) : rtLive ? (
              <>
                <Radio size={15} /> Disconnect
              </>
            ) : (
              <>
                <Radio size={15} /> Connect
              </>
            )}
          </Button>
        )}
      </div>

      {mcpDialog}
      {(curlNote || notice) && (
        <div role="status" className="-mt-1 text-[11px] text-emerald-600 dark:text-emerald-400">
          {curlNote ?? notice}
        </div>
      )}

      {/* Undefined-variable hint: the most common reason a request "doesn't work". */}
      {undef.length > 0 && <UndefinedVarBar names={undef} activeEnv={activeEnv} />}

      {/* Builder tabs + request options */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented options={tabs} value={tab} onChange={setBuilderTab} compact />
        {isGrpc ? <GrpcOptions /> : <RequestOptions />}
      </div>

      {/* Tab content */}
      <div className="min-h-0 flex-1 overflow-auto">
        {tab === "message" && <GrpcMessageTab />}
        {tab === "definition" && <GrpcDefinitionTab />}
        {tab === "params" && (
          <div className="space-y-4">
            <KeyValueEditor
              items={request.queryParams}
              onChange={(queryParams) => patch({ queryParams, url: urlFromParams(request.url, queryParams) })}
              keyPlaceholder="param"
              valuePlaceholder="value"
              bulkEdit
              descriptions
              varSuggestions={varSuggestions}
            />
            {(request.pathVariables?.length ?? 0) > 0 && (
              <PathVariablesEditor
                rows={request.pathVariables ?? []}
                onChange={(pathVariables) => patch({ pathVariables })}
                suggestions={varSuggestions}
              />
            )}
          </div>
        )}
        {tab === "headers" && mcpStdio && (
          <div className="space-y-2">
            <p className="text-[11px] text-slate-400">
              Environment variables for the server process (API keys, config). <code>{"{{variables}}"}</code> work here. Set PATH if
              Pulse can't find the program.
            </p>
            <KeyValueEditor
              items={request.mcp?.env ?? []}
              onChange={(env) => patch({ mcp: { ...request.mcp, env } })}
              keyPlaceholder="NAME"
              valuePlaceholder="value"
              bulkEdit
              varSuggestions={varSuggestions}
            />
          </div>
        )}
        {tab === "headers" && isGrpc && (
          <div className="space-y-2">
            <p className="text-[11px] text-slate-400">
              Metadata sent with the call (gRPC headers). <code>{"{{variables}}"}</code> work here; keys ending in <code>-bin</code> take base64 values.
            </p>
            <KeyValueEditor
              items={request.headers}
              onChange={(headers) => patch({ headers })}
              keyPlaceholder="key"
              valuePlaceholder="value"
              bulkEdit
              descriptions
              varSuggestions={varSuggestions}
            />
          </div>
        )}
        {tab === "headers" && !mcpStdio && !isGrpc && (
          <div>
            <AutoHeaders />
            <KeyValueEditor
              items={request.headers}
              onChange={(headers) => patch({ headers })}
              keyPlaceholder="Header-Name"
              valuePlaceholder="value"
              bulkEdit
              descriptions
              varSuggestions={varSuggestions}
              toolbar={<HeaderPresets />}
            />
          </div>
        )}
        {tab === "auth" && <RequestAuthEditor />}
        {tab === "body" && <BodyEditor />}
        {tab === "scripts" && <ScriptsTab />}
        {tab === "network" && <NetworkOptions />}
        {tab === "docs" && (
          <DocsEditor
            key={activeTabId}
            value={request.description ?? ""}
            onChange={(description) => patch({ description })}
            placeholder={"What this request does, required headers, example values…\n\n## Notes\n- Returns 404 when the user doesn't exist"}
          />
        )}
      </div>
    </div>
  );
}

/** gRPC call options: certificate checks and the deadline for unary calls. */
function GrpcOptions() {
  const request = useStore((s) => s.request);
  const patch = useStore((s) => s.patch);
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
      <label className="no-drag flex cursor-pointer items-center gap-1.5" title="Check the server's TLS certificate (turn off for self-signed certificates in development).">
        <input type="checkbox" checked={request.verifyTls} onChange={(e) => patch({ verifyTls: e.target.checked })} className="h-3.5 w-3.5 cursor-pointer accent-indigo-500" />
        Verify TLS
      </label>
      <label className="no-drag flex items-center gap-1.5" title="A unary call fails with DEADLINE_EXCEEDED after this long (sent to the server as grpc-timeout). Streams have no deadline.">
        Deadline
        <input
          type="number"
          min={1}
          max={600}
          value={Math.round((request.timeoutMs || 30000) / 1000)}
          onChange={(e) => patch({ timeoutMs: Math.max(1, Math.min(600, Number(e.target.value) || 30)) * 1000 })}
          aria-label="Deadline in seconds"
          className="no-drag w-14 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-right text-xs text-slate-700 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-200"
        />
        s
      </label>
    </div>
  );
}

function RequestOptions() {
  const request = useStore((s) => s.request);
  const patch = useStore((s) => s.patch);
  const [more, setMore] = useState(false);
  const changed =
    (request.maxRedirects ?? 10) !== 10 ||
    !!request.followOriginalMethod ||
    !!request.followAuthHeader ||
    !!request.disableCookieJar ||
    request.httpVersion === "http1";
  return (
    <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
      <label className="no-drag flex cursor-pointer items-center gap-1.5">
        <input
          type="checkbox"
          checked={request.followRedirects}
          onChange={(e) => patch({ followRedirects: e.target.checked })}
          className="h-3.5 w-3.5 cursor-pointer accent-indigo-500"
        />
        Follow redirects
      </label>
      <label className="no-drag flex cursor-pointer items-center gap-1.5">
        <input
          type="checkbox"
          checked={request.verifyTls}
          onChange={(e) => patch({ verifyTls: e.target.checked })}
          className="h-3.5 w-3.5 cursor-pointer accent-indigo-500"
        />
        Verify TLS
      </label>
      <label
        className="no-drag flex cursor-pointer items-center gap-1.5"
        title="Keep-alive: reuse the pooled connection to the same origin on the next send (skips DNS/TCP/TLS). Watch the Network tab — those phases drop to 0 ms on reuse."
      >
        <input
          type="checkbox"
          checked={request.reuseConnection}
          onChange={(e) => patch({ reuseConnection: e.target.checked })}
          className="h-3.5 w-3.5 cursor-pointer accent-indigo-500"
        />
        Keep-alive
      </label>
      <label
        className="no-drag ml-auto flex items-center gap-1.5"
        title="Request timeout — the whole request, including redirects, is bounded by this."
      >
        Timeout
        <input
          type="number"
          min={1}
          max={600}
          value={Math.round((request.timeoutMs || 30000) / 1000)}
          onChange={(e) => {
            const secs = Math.max(1, Math.min(600, Number(e.target.value) || 30));
            patch({ timeoutMs: secs * 1000 });
          }}
          className="no-drag w-14 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-right text-xs text-slate-700 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-200"
        />
        s
      </label>
      <button
        type="button"
        onClick={() => setMore((m) => !m)}
        aria-expanded={more}
        className={cx(
          "no-drag rounded px-1.5 py-0.5 transition hover:text-indigo-500",
          changed && "font-medium text-indigo-500",
        )}
        title="Redirect, cookie and HTTP version settings"
      >
        {more ? "Fewer settings" : changed ? "More settings •" : "More settings"}
      </button>
    </div>
    {more && (
      <div className="grid gap-2 rounded-lg border border-slate-200 p-3 text-xs text-slate-600 sm:grid-cols-2 dark:border-white/[0.07] dark:text-slate-300">
        <label className="no-drag flex items-center gap-2" title="Stop after this many redirects (0–50).">
          Max redirects
          <input
            type="number"
            min={0}
            max={50}
            value={request.maxRedirects ?? 10}
            disabled={!request.followRedirects}
            onChange={(e) => patch({ maxRedirects: Math.max(0, Math.min(50, Math.round(Number(e.target.value) || 0))) })}
            className="w-14 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-right text-slate-700 outline-none focus:border-indigo-400 disabled:opacity-50 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-200"
          />
        </label>
        <label className="no-drag flex items-center gap-2">
          HTTP version
          <select
            value={request.httpVersion === "http1" ? "http1" : "auto"}
            onChange={(e) => patch({ httpVersion: e.target.value === "http1" ? "http1" : "" })}
            className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-slate-700 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-[#141922] dark:text-slate-200"
          >
            <option value="auto">Auto (HTTP/2 when offered)</option>
            <option value="http1">HTTP/1.1 only</option>
          </select>
        </label>
        <label className="no-drag flex cursor-pointer items-center gap-2" title="On 301/302, keep the method and body instead of switching to GET (303 always switches).">
          <input
            type="checkbox"
            checked={!!request.followOriginalMethod}
            disabled={!request.followRedirects}
            onChange={(e) => patch({ followOriginalMethod: e.target.checked })}
            className="h-3.5 w-3.5 cursor-pointer accent-indigo-500"
          />
          Keep the original method on redirect
        </label>
        <label
          className="no-drag flex cursor-pointer items-center gap-2"
          title="Normally the Authorization header is dropped when a redirect leads to another host, so credentials can't leak. Only turn this on for hosts you trust."
        >
          <input
            type="checkbox"
            checked={!!request.followAuthHeader}
            disabled={!request.followRedirects}
            onChange={(e) => patch({ followAuthHeader: e.target.checked })}
            className="h-3.5 w-3.5 cursor-pointer accent-indigo-500"
          />
          Keep Authorization on cross-host redirects
          {request.followAuthHeader && <span className="text-amber-500">(sends your credentials to the new host)</span>}
        </label>
        <label className="no-drag flex cursor-pointer items-center gap-2" title="Don't send cookies from the cookie jar, and don't save the ones this response sets.">
          <input
            type="checkbox"
            checked={!!request.disableCookieJar}
            onChange={(e) => patch({ disableCookieJar: e.target.checked })}
            className="h-3.5 w-3.5 cursor-pointer accent-indigo-500"
          />
          Don't use the cookie jar for this request
        </label>
      </div>
    )}
    </div>
  );
}

function NetworkOptions() {
  const request = useStore((s) => s.request);
  const patch = useStore((s) => s.patch);
  const textareaCls =
    "no-drag w-full resize-y rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-[11px] leading-relaxed text-slate-800 outline-none placeholder:text-slate-400 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/20 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100 dark:placeholder:text-slate-500";

  return (
    <div className="max-w-2xl space-y-5">
      {/* Keep-alive */}
      <label className="no-drag flex cursor-pointer items-start gap-2.5">
        <input
          type="checkbox"
          checked={request.reuseConnection}
          onChange={(e) => patch({ reuseConnection: e.target.checked })}
          className="mt-0.5 h-4 w-4 cursor-pointer accent-indigo-500"
        />
        <span className="text-xs">
          <span className="font-semibold text-slate-700 dark:text-slate-200">
            Reuse connection (keep-alive)
          </span>
          <span className="mt-0.5 block text-slate-500 dark:text-slate-400">
            Pool and reuse the TCP/TLS connection to the same origin across sends.
            On a reused connection DNS, TCP and TLS all read 0&nbsp;ms in the Network
            tab — a direct measure of the handshake you saved.
          </span>
        </span>
      </label>

      {/* HTTP proxy */}
      <div className="space-y-1.5">
        <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
          HTTP proxy
        </div>
        <TextInput
          value={request.proxyUrl}
          onChange={(e) => patch({ proxyUrl: e.target.value })}
          placeholder="http://user:pass@proxy.host:8080"
          className="font-mono"
        />
        <p className="text-[11px] text-slate-400 dark:text-slate-500">
          Tunnels every request through the proxy via HTTP <code>CONNECT</code>.
          Optional <code>user:pass@</code> adds Proxy-Authorization. (SOCKS is not
          supported.)
        </p>
      </div>

      {/* Unix socket */}
      <div className="space-y-1.5">
        <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">Unix socket</div>
        <TextInput
          value={request.unixSocket ?? ""}
          onChange={(e) => patch({ unixSocket: e.target.value })}
          placeholder="/var/run/docker.sock"
          aria-label="Unix socket path"
          className="font-mono"
        />
        <p className="text-[11px] text-slate-400 dark:text-slate-500">
          Sends the request over a socket file instead of the network, like curl's <code>--unix-socket</code> — e.g. the Docker
          API with the URL <code>http://localhost/v1.43/containers/json</code>. The URL still sets the path and Host.
        </p>
      </div>

      {/* mTLS */}
      <div className="space-y-2">
        <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
          Client certificate (mutual TLS)
        </div>
        <div className="space-y-1">
          <label className="text-[11px] text-slate-500 dark:text-slate-400">
            Certificate chain (PEM)
          </label>
          <textarea
            value={request.clientCertPem}
            onChange={(e) => patch({ clientCertPem: e.target.value })}
            placeholder={"-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----"}
            spellCheck={false}
            rows={4}
            className={textareaCls}
          />
        </div>
        <div className="space-y-1">
          <label className="text-[11px] text-slate-500 dark:text-slate-400">
            Private key (PEM — PKCS#8, PKCS#1 or SEC1)
          </label>
          <textarea
            value={request.clientKeyPem}
            onChange={(e) => patch({ clientKeyPem: e.target.value })}
            placeholder={"-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----"}
            spellCheck={false}
            rows={4}
            className={textareaCls}
          />
        </div>
        <p className="text-[11px] text-slate-400 dark:text-slate-500">
          Presented to servers that request a client certificate. Both fields are
          required together. Keys are kept only with this request.
        </p>
      </div>
    </div>
  );
}

/** Binds the shared AuthEditor to the current request's auth. */
function RequestAuthEditor() {
  const auth = useStore((s) => s.request.auth);
  const patch = useStore((s) => s.patch);
  const source = useStore((s) => s.collectionSource);
  const collections = useStore((s) => s.collections);
  const col = source ? collections.find((c) => c.id === source.collectionId) : undefined;
  const note = auth.kind === "inherit" ? inheritedAuthSource(col, source?.itemId) : null;
  return (
    <AuthEditor
      value={auth}
      onChange={(partial) => patch({ auth: { ...auth, ...partial } })}
      allowInherit
      inheritNote={note}
    />
  );
}

export function AuthEditor({
  value,
  onChange,
  allowInherit = false,
  inheritNote,
}: {
  value: Auth;
  onChange: (partial: Partial<Auth>) => void;
  /** Offer "Inherit auth from parent" (only for requests inside a collection). */
  allowInherit?: boolean;
  /** Where the inherited auth comes from, shown when kind is "inherit". */
  inheritNote?: string | null;
}) {
  const auth = value;
  const setAuth = onChange;

  const [fetching, setFetching] = useState(false);
  const [tokenMsg, setTokenMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const browserGrant = auth.grantType === "authorization_code" || auth.grantType === "authorization_code_pkce" || auth.grantType === "implicit";

  const getToken = async () => {
    setFetching(true);
    setTokenMsg(browserGrant ? { text: "Finish signing in in your browser — Pulse is waiting (up to 5 minutes)…", ok: true } : null);
    try {
      const vars = useStore.getState().activeVars();
      const t = await obtainToken(auth, vars);
      setAuth(tokenFields(auth, t));
      setTokenMsg({
        text: `Token received${t.expiresIn ? ` · expires in ${formatDuration(t.expiresIn)}` : ""}${t.refreshToken ? " · refresh token saved" : ""}`,
        ok: true,
      });
    } catch (e) {
      setTokenMsg({ text: e instanceof Error ? e.message : String(e), ok: false });
    } finally {
      setFetching(false);
    }
  };

  const refreshNow = async () => {
    setFetching(true);
    setTokenMsg(null);
    try {
      const vars = useStore.getState().activeVars();
      const upd = await refreshIfExpired({ ...auth, autoRefresh: true, expiresAt: 1 }, vars);
      if (upd) {
        setAuth(upd);
        setTokenMsg({ text: "Token refreshed", ok: true });
      }
    } catch (e) {
      setTokenMsg({ text: e instanceof Error ? e.message : String(e), ok: false });
    } finally {
      setFetching(false);
    }
  };

  return (
    <div className="max-w-xl space-y-3">
      <Field label="Type">
        <Select
          value={auth.kind}
          onChange={(e) => setAuth({ kind: e.target.value as Auth["kind"] })}
        >
          {allowInherit && <option value="inherit">Inherit from parent</option>}
          <option value="none">No Auth</option>
          <option value="bearer">Bearer Token</option>
          <option value="basic">Basic Auth</option>
          <option value="apikey">API Key</option>
          <option value="oauth2">OAuth 2.0</option>
          <option value="oauth1">OAuth 1.0</option>
          <option value="jwt">JWT Bearer</option>
          <option value="digest">Digest Auth</option>
          <option value="awsv4">AWS Signature</option>
          <option value="hawk">Hawk Authentication</option>
          <option value="edgegrid">Akamai EdgeGrid</option>
          <option value="asap">ASAP (Atlassian)</option>
        </Select>
      </Field>

      {auth.kind === "inherit" && (
        <p className="text-xs text-slate-400 dark:text-slate-500">
          {inheritNote
            ? `Using auth inherited from ${inheritNote}.`
            : "This request inherits auth from its collection or folder. No parent auth is set, so it sends unauthenticated."}
        </p>
      )}

      {auth.kind === "bearer" && (
        <Field label="Token">
          <TextInput
            value={auth.token}
            onChange={(e) => setAuth({ token: e.target.value })}
            placeholder="eyJhbGci…"
            className="font-mono"
          />
        </Field>
      )}

      {(auth.kind === "basic" || auth.kind === "digest") && (
        <>
          <Field label="Username">
            <TextInput
              value={auth.username}
              onChange={(e) => setAuth({ username: e.target.value })}
            />
          </Field>
          <Field label="Password">
            <TextInput
              type="password"
              value={auth.password}
              onChange={(e) => setAuth({ password: e.target.value })}
            />
          </Field>
          {auth.kind === "digest" && (
            <p className="text-xs text-slate-400 dark:text-slate-500">
              Digest sends an unauthenticated request first, then answers the
              server’s challenge (MD5 / SHA-256) automatically.
            </p>
          )}
        </>
      )}

      {auth.kind === "awsv4" && (
        <>
          <Field label="Access Key ID">
            <TextInput
              value={auth.awsAccessKey}
              onChange={(e) => setAuth({ awsAccessKey: e.target.value })}
              placeholder="AKIA…"
              className="font-mono"
            />
          </Field>
          <Field label="Secret Access Key">
            <TextInput
              type="password"
              value={auth.awsSecretKey}
              onChange={(e) => setAuth({ awsSecretKey: e.target.value })}
              className="font-mono"
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Region">
              <TextInput
                value={auth.awsRegion}
                onChange={(e) => setAuth({ awsRegion: e.target.value })}
                placeholder="us-east-1"
                className="font-mono"
              />
            </Field>
            <Field label="Service">
              <TextInput
                value={auth.awsService}
                onChange={(e) => setAuth({ awsService: e.target.value })}
                placeholder="execute-api"
                className="font-mono"
              />
            </Field>
          </div>
          <Field label="Session Token (optional)">
            <TextInput
              value={auth.awsSessionToken}
              onChange={(e) => setAuth({ awsSessionToken: e.target.value })}
              placeholder="for temporary STS credentials"
              className="font-mono"
            />
          </Field>
          <AwsPlacement auth={auth} setAuth={setAuth} />
          <p className="text-xs text-slate-400 dark:text-slate-500">
            Signs each request with AWS Signature v4. Region defaults to us-east-1 and service to execute-api
            (API Gateway); for S3 the payload hash header is added too. “URL (presigned)” puts the signature in
            the query string instead.
          </p>
        </>
      )}
      {auth.kind === "jwt" && <JwtEditor auth={auth} setAuth={setAuth} />}
      {auth.kind === "asap" && <AsapEditor auth={auth} setAuth={setAuth} />}
      {auth.kind === "oauth1" && <OAuth1Editor auth={auth} setAuth={setAuth} />}
      {auth.kind === "hawk" && <HawkEditor auth={auth} setAuth={setAuth} />}
      {auth.kind === "edgegrid" && <EdgeGridEditor auth={auth} setAuth={setAuth} />}

      {auth.kind === "apikey" && (
        <>
          <Field label="Key">
            <TextInput
              value={auth.apiKeyName}
              onChange={(e) => setAuth({ apiKeyName: e.target.value })}
              placeholder="X-API-Key"
            />
          </Field>
          <Field label="Value">
            <TextInput
              value={auth.apiKeyValue}
              onChange={(e) => setAuth({ apiKeyValue: e.target.value })}
              className="font-mono"
            />
          </Field>
          <Field label="Add to">
            <Select
              value={auth.apiKeyIn}
              onChange={(e) =>
                setAuth({ apiKeyIn: e.target.value as "header" | "query" })
              }
            >
              <option value="header">Header</option>
              <option value="query">Query param</option>
            </Select>
          </Field>
        </>
      )}

      {auth.kind === "oauth2" && (
        <>
          <Field label="Grant type">
            <Select
              value={auth.grantType}
              onChange={(e) => setAuth({ grantType: e.target.value as Auth["grantType"] })}
            >
              <option value="authorization_code_pkce">Authorization Code (with PKCE)</option>
              <option value="authorization_code">Authorization Code</option>
              <option value="client_credentials">Client Credentials</option>
              <option value="password">Password Credentials</option>
              <option value="implicit">Implicit</option>
            </Select>
          </Field>
          {browserGrant && (
            <Field label="Auth URL">
              <TextInput
                value={auth.authUrl ?? ""}
                onChange={(e) => setAuth({ authUrl: e.target.value })}
                placeholder="https://id.example.com/oauth/authorize"
                className="font-mono"
              />
            </Field>
          )}
          {auth.grantType !== "implicit" && (
            <Field label="Access Token URL">
              <TextInput
                value={auth.tokenUrl}
                onChange={(e) => setAuth({ tokenUrl: e.target.value })}
                placeholder="https://id.example.com/oauth/token"
                className="font-mono"
              />
            </Field>
          )}
          {browserGrant && (
            <>
              <Field label="Callback URL">
                <TextInput
                  value={auth.redirectUri ?? ""}
                  onChange={(e) => setAuth({ redirectUri: e.target.value })}
                  placeholder={DEFAULT_REDIRECT}
                  className="font-mono"
                />
              </Field>
              <p className="-mt-1 pl-[6.75rem] text-[11px] leading-snug text-slate-400">
                Register this exact URL as a redirect URI with your provider. Pulse listens on it (on this machine only)
                while you sign in in your browser.
              </p>
            </>
          )}
          <Field label="Client ID">
            <TextInput value={auth.clientId} onChange={(e) => setAuth({ clientId: e.target.value })} />
          </Field>
          {auth.grantType !== "implicit" && (
            <Field label="Client Secret">
              <TextInput
                type="password"
                value={auth.clientSecret}
                onChange={(e) => setAuth({ clientSecret: e.target.value })}
                placeholder={auth.grantType === "authorization_code_pkce" ? "optional for public clients" : undefined}
              />
            </Field>
          )}
          {auth.grantType === "password" && (
            <>
              <Field label="Username">
                <TextInput value={auth.username} onChange={(e) => setAuth({ username: e.target.value })} />
              </Field>
              <Field label="Password">
                <TextInput type="password" value={auth.password} onChange={(e) => setAuth({ password: e.target.value })} />
              </Field>
            </>
          )}
          <Field label="Scope">
            <TextInput value={auth.scope} onChange={(e) => setAuth({ scope: e.target.value })} placeholder="read write (space-separated)" />
          </Field>
          <Field label="Audience">
            <TextInput value={auth.audience} onChange={(e) => setAuth({ audience: e.target.value })} placeholder="optional (Auth0 etc.)" />
          </Field>
          {auth.grantType === "authorization_code_pkce" && (
            <Field label="Code challenge">
              <Select
                value={auth.codeChallengeMethod === "plain" ? "plain" : "S256"}
                onChange={(e) => setAuth({ codeChallengeMethod: e.target.value as "S256" | "plain" })}
              >
                <option value="S256">SHA-256 (S256)</option>
                <option value="plain">Plain</option>
              </Select>
            </Field>
          )}
          {auth.grantType !== "implicit" && (
            <Field label="Client auth">
              <Select value={auth.clientAuth} onChange={(e) => setAuth({ clientAuth: e.target.value as "body" | "basic" })}>
                <option value="body">Send in body</option>
                <option value="basic">Send as Basic auth header</option>
              </Select>
            </Field>
          )}
          <Field label="Header prefix">
            <TextInput value={auth.tokenPrefix} onChange={(e) => setAuth({ tokenPrefix: e.target.value })} placeholder="Bearer" className="w-32" />
          </Field>
          <div className="space-y-2 rounded-lg border border-slate-200 p-3 dark:border-white/[0.07]">
            <Field label="Access Token">
              <TextInput
                value={auth.accessToken}
                onChange={(e) => setAuth({ accessToken: e.target.value, expiresAt: 0 })}
                placeholder="Get a token below, or paste one — applied on send"
                className="font-mono"
              />
            </Field>
            {(auth.expiresAt ?? 0) > 0 && auth.accessToken && <TokenExpiry expiresAt={auth.expiresAt!} />}
            {auth.refreshToken && (
              <div className="flex flex-wrap items-center gap-3 pl-[6.75rem] text-[11px] text-slate-500">
                <span>Refresh token saved</span>
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={!!auth.autoRefresh}
                    onChange={(e) => setAuth({ autoRefresh: e.target.checked })}
                    className="h-3.5 w-3.5 cursor-pointer accent-indigo-500"
                  />
                  Refresh automatically when it expires
                </label>
                <button onClick={refreshNow} disabled={fetching} className="text-indigo-500 hover:underline disabled:opacity-50">
                  Refresh now
                </button>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" onClick={getToken} disabled={fetching}>
                {fetching && <Spinner />} {browserGrant ? "Get New Access Token (opens browser)" : "Get New Access Token"}
              </Button>
              {tokenMsg && (
                <span className={cx("text-[11px]", tokenMsg.ok ? "text-emerald-500" : "text-rose-500")}>{tokenMsg.text}</span>
              )}
            </div>
          </div>
        </>
      )}

      {auth.kind === "none" && (
        <p className="text-xs text-slate-400 dark:text-slate-500">
          This request will be sent without authentication.
        </p>
      )}
    </div>
  );
}

function formatDuration(secs: number): string {
  if (secs < 90) return `${Math.round(secs)} s`;
  if (secs < 5400) return `${Math.round(secs / 60)} min`;
  return `${Math.round(secs / 3600)} h`;
}

/** "Expires in 54 min" / "Expired 3 min ago", ticking every 30 s. */
function TokenExpiry({ expiresAt }: { expiresAt: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const left = (expiresAt - now) / 1000;
  return (
    <div className={cx("pl-[6.75rem] text-[11px]", left > 60 ? "text-slate-500" : left > 0 ? "text-amber-500" : "text-rose-500")}>
      {left > 0 ? `Expires in ${formatDuration(left)}` : `Expired ${formatDuration(-left)} ago`}
    </div>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-3">
      <label className="w-24 shrink-0 text-xs font-medium text-slate-500 dark:text-slate-400">
        {label}
      </label>
      <div className="flex-1">{children}</div>
    </div>
  );
}

/** Values for the URL's `:name` path segments. Names come from the URL (edit
 *  them there); only values are typed here. */
function PathVariablesEditor({
  rows,
  onChange,
  suggestions,
}: {
  rows: KeyValue[];
  onChange: (rows: KeyValue[]) => void;
  suggestions: string[];
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between">
        <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          Path variables
        </h3>
        <span className="text-[11px] text-slate-400">From :name segments in the URL</span>
      </div>
      <div className="overflow-hidden rounded-lg border border-slate-200 dark:border-white/[0.07]">
        {rows.map((row, i) => (
          <div
            key={row.key}
            className="flex items-center gap-2 border-b border-slate-100 px-2 py-1 last:border-0 dark:border-white/[0.05]"
          >
            <span className="w-40 shrink-0 truncate px-1 font-mono text-xs text-slate-500 dark:text-slate-400">
              :{row.key}
            </span>
            <VarAutocomplete
              value={row.value}
              onValueChange={(value) => onChange(rows.map((r, n) => (n === i ? { ...r, value } : r)))}
              suggestions={suggestions}
              placeholder="value"
              ariaLabel={`Value for :${row.key}`}
              spellCheck={false}
              className="no-drag w-full bg-transparent px-1 py-1 font-mono text-xs text-slate-800 outline-none placeholder:text-slate-400 dark:text-slate-100 dark:placeholder:text-slate-600"
            />
          </div>
        ))}
      </div>
    </div>
  );
}

/** The amber "undefined variable" bar. When an environment is active, each
 *  missing `{{var}}` is a button that defines it inline — fix it and keep
 *  testing without opening the environment editor. */
function UndefinedVarBar({ names, activeEnv }: { names: string[]; activeEnv?: SavedEnvironment }) {
  const upsertEnv = useStore((s) => s.upsertEnv);
  const globals = useStore((s) => s.globals);
  const setGlobals = useStore((s) => s.setGlobals);
  // Where a value typed here goes: the active environment, else Globals (which
  // always apply), so the fix works even with no environment selected.
  const target = activeEnv ? activeEnv.name : "Globals";
  const [editing, setEditing] = useState<string | null>(null);
  const [val, setVal] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) {
      setVal("");
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [editing]);

  const setVaultSecret = useStore((s) => s.setVaultSecret);
  const isVault = (n: string) => n.startsWith("vault:");
  const save = async () => {
    if (!editing) return;
    // A {{vault:name}} reference is fixed by adding the secret to the Vault
    // (Keychain), never by writing it into an environment.
    if (isVault(editing)) {
      await setVaultSecret(editing.slice(6).trim(), val);
      setEditing(null);
      return;
    }
    const upsert = (list: KeyValue[]) => {
      const vars = list.slice();
      const idx = vars.findIndex((v) => v.key === editing);
      if (idx >= 0) vars[idx] = { ...vars[idx], value: val, enabled: true };
      else vars.push({ enabled: true, key: editing, value: val });
      return vars;
    };
    if (activeEnv) await upsertEnv({ ...activeEnv, variables: upsert(activeEnv.variables) });
    else await setGlobals(upsert(globals));
    setEditing(null);
  };

  return (
    <div className="-mt-1 flex items-start gap-2 rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-800 dark:border-amber-400/25 dark:bg-amber-400/[0.07] dark:text-amber-200/90">
      <AlertTriangle size={13} className="mt-px shrink-0" />
      {editing ? (
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="shrink-0 font-mono">{`{{${editing}}}`} =</span>
          <input
            ref={inputRef}
            value={val}
            onChange={(e) => setVal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") save();
              else if (e.key === "Escape") setEditing(null);
            }}
            placeholder={isVault(editing) ? "secret value (saved in the Keychain)" : "value"}
            type={isVault(editing) ? "password" : "text"}
            autoComplete="off"
            className="min-w-0 flex-1 rounded border border-amber-400/60 bg-white/70 px-1.5 py-0.5 font-mono text-[11px] text-slate-800 outline-none dark:bg-black/20 dark:text-slate-100"
          />
          <button
            onClick={save}
            className="shrink-0 rounded bg-amber-500/90 px-2 py-0.5 font-medium text-white hover:bg-amber-500"
          >
            Save
          </button>
          <button
            onClick={() => setEditing(null)}
            className="shrink-0 px-1 text-amber-700/70 hover:text-amber-900 dark:text-amber-200/70"
          >
            Cancel
          </button>
        </div>
      ) : (
        <div className="min-w-0">
          {activeEnv ? (
            <>
              Not defined in <span className="font-semibold">{activeEnv.name}</span>
              <span className="text-amber-700/70 dark:text-amber-200/60"> — click to set: </span>
            </>
          ) : (
            <>
              No environment selected
              <span className="text-amber-700/70 dark:text-amber-200/60">
                {" "}
                — pick one in the top bar, or click to set as a global:{" "}
              </span>
            </>
          )}
          <span className="inline-flex flex-wrap gap-1 align-middle">
            {names.slice(0, 8).map((n) => (
              <button
                key={n}
                onClick={() => setEditing(n)}
                title={isVault(n) ? `Add ${n.slice(6)} to the Vault (Keychain)` : `Define ${n} in ${target}`}
                className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono underline-offset-2 hover:bg-amber-500/25 hover:underline"
              >
                {`{{${n}}}`}
              </button>
            ))}
            {names.length > 8 && <span className="opacity-70">+{names.length - 8} more</span>}
          </span>
        </div>
      )}
    </div>
  );
}

function SaveControl() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const request = useStore((s) => s.request);
  const saveCurrent = useStore((s) => s.saveCurrent);
  const saveToCollection = useStore((s) => s.saveToCollection);
  const updateCollectionRequest = useStore((s) => s.updateCollectionRequest);
  const source = useStore((s) => s.collectionSource);
  const collections = useStore((s) => s.collections);
  // Where a new save goes: "" = Saved requests, "c:<id>" = a collection's top
  // level, "f:<collectionId>:<folderId>" = inside a folder.
  const [location, setLocation] = useState("");
  const locations = useMemo(() => {
    const out: { value: string; label: string }[] = [];
    const walk = (colId: string, items: CollectionItem[], depth: number, path: string) => {
      for (const it of items) {
        if (it.kind !== "folder") continue;
        out.push({ value: `f:${colId}:${it.id}`, label: `${"  ".repeat(depth)}${path} / ${it.name}` });
        walk(colId, it.children ?? [], depth + 1, `${path} / ${it.name}`);
      }
    };
    for (const c of collections) {
      out.push({ value: `c:${c.id}`, label: c.name });
      walk(c.id, c.items, 1, c.name);
    }
    return out;
  }, [collections]);

  const clearTimer = () => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  useEffect(() => clearTimer, []); // clear any pending timer on unmount

  const close = () => {
    clearTimer();
    setOpen(false);
  };

  const openDialog = () => {
    clearTimer(); // cancel a stale auto-close from a previous save
    // Prefer the current request name; otherwise derive one from the URL.
    let def = useStore.getState().requestName.trim();
    if (!def) {
      try {
        const u = new URL(
          request.url.includes("://") ? request.url : `https://${request.url}`,
        );
        def = `${request.method} ${u.host}${u.pathname === "/" ? "" : u.pathname}`;
      } catch {
        def = "Untitled request";
      }
    }
    setName(def);
    setMsg(null);
    // Default to where this request came from, else the Saved list.
    setLocation(source ? `c:${source.collectionId}` : "");
    setOpen(true);
  };

  // Cmd/Ctrl+S saves in place when the request already has a home (its
  // collection item or Saved entry), like Postman; otherwise, and with Shift
  // (Save as…), it opens this dialog. A ref keeps the listener current.
  const saveInPlace = useStore((s) => s.saveInPlace);
  const [savedFlash, setSavedFlash] = useState<{ text: string; ok: boolean } | null>(null);
  const flashSaved = (f: { text: string; ok: boolean }) => {
    setSavedFlash(f);
    setTimeout(() => setSavedFlash(null), f.ok ? 1400 : 4000);
  };
  const quickSave = async () => {
    try {
      if (!(await saveInPlace())) openDialog();
      else flashSaved({ text: source ? "Saved to collection" : "Saved", ok: true });
    } catch (e) {
      flashSaved({ text: e instanceof Error ? e.message : String(e), ok: false });
    }
  };
  const openRef = useRef(openDialog);
  openRef.current = openDialog;
  const quickRef = useRef(quickSave);
  quickRef.current = quickSave;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (e.shiftKey) openRef.current();
        else void quickRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Autosave (Settings → General): requests that already have a home save
  // themselves shortly after the last edit.
  const autosave = useStore((s) => s.autosave);
  useEffect(() => {
    if (!autosave) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = useStore.subscribe((s, prev) => {
      if (s.request === prev.request && s.requestName === prev.requestName) return;
      if (s.activeTabId !== prev.activeTabId) return; // switching tabs isn't an edit
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const st = useStore.getState();
        if (!tabIsDirty(st.requestName, st.request, st.baseline)) return;
        if (!st.collectionSource && !st.activeId) return;
        st.saveInPlace()
          .then((ok) => ok && flashSaved({ text: "Autosaved", ok: true }))
          .catch((e) => flashSaved({ text: `Autosave failed: ${e instanceof Error ? e.message : String(e)}`, ok: false }));
      }, 1500);
    });
    return () => {
      unsub();
      if (timer) clearTimeout(timer);
    };
  }, [autosave]);

  const run = async (fn: () => Promise<void>, ok: string) => {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setMsg({ text: ok, ok: true });
      clearTimer();
      closeTimer.current = setTimeout(() => setOpen(false), 650);
    } catch (e) {
      setMsg({ text: String(e), ok: false });
    } finally {
      setBusy(false);
    }
  };

  const update = () => run(() => updateCollectionRequest(), "Updated in collection");
  const saveNew = () => {
    if (!name.trim()) return;
    if (!location) {
      run(() => saveCurrent(name), "Saved");
      return;
    }
    const [kind, colId, folderId] = location.split(":");
    const target = locations.find((l) => l.value === location)?.label.trim() ?? "collection";
    run(() => saveToCollection(colId, kind === "f" ? folderId : null, name), `Saved to ${target}`);
  };

  return (
    <>
      <span className="relative">
        <Button variant="subtle" onClick={openDialog} title="Save request (⌘S saves in place, ⇧⌘S saves as…)">
          <Save size={15} />
        </Button>
        {savedFlash && (
          <span role="status" className={cx("absolute right-0 top-full z-10 mt-1 whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] shadow", savedFlash.ok ? "bg-emerald-500 text-white" : "bg-rose-500 text-white")}>
            {savedFlash.text}
          </span>
        )}
      </span>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm"
          onClick={close}
        >
          <Panel className="w-96 max-w-[90vw] p-4 shadow-2xl">
            <div onClick={(e) => e.stopPropagation()} className="space-y-3">
              <div className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                Save request
              </div>

              {source && (
                <>
                  <button
                    onClick={update}
                    disabled={busy}
                    className="no-drag flex w-full items-center gap-2 rounded-lg border border-indigo-300/50 bg-indigo-50 px-3 py-2 text-left text-xs transition hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:hover:bg-indigo-500/20"
                  >
                    <Save size={14} className="shrink-0 text-indigo-500" />
                    <span className="min-w-0">
                      <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                        Update “{source.itemName}”
                      </span>
                      <span className="block truncate text-indigo-600/70 dark:text-indigo-300/60">
                        in {source.collectionName}
                      </span>
                    </span>
                  </button>
                  <div className="flex items-center gap-2 text-[11px] text-slate-400">
                    <div className="h-px flex-1 bg-slate-200 dark:bg-white/[0.08]" />
                    or save as a new request
                    <div className="h-px flex-1 bg-slate-200 dark:bg-white/[0.08]" />
                  </div>
                </>
              )}

              <TextInput
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") saveNew();
                  if (e.key === "Escape") close();
                }}
                placeholder="Request name"
              />
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Save to</span>
                <Select value={location} onChange={(e) => setLocation(e.target.value)} aria-label="Save to">
                  <option value="">Saved requests (no collection)</option>
                  {locations.map((l) => (
                    <option key={l.value} value={l.value}>
                      {l.label}
                    </option>
                  ))}
                </Select>
              </label>
              {msg && (
                <div className={cx("text-xs", msg.ok ? "text-emerald-500" : "text-rose-500")}>
                  {msg.text}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={close}>
                  Cancel
                </Button>
                <Button variant="primary" onClick={saveNew} disabled={busy || !name.trim()}>
                  {source ? "Save as new" : "Save"}
                </Button>
              </div>
            </div>
          </Panel>
        </div>
      )}
    </>
  );
}

function ImportCurlControl() {
  const setRequest = useStore((s) => s.setRequest);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);

  const doImport = () => {
    const parsed = parseCurl(text);
    if (!parsed) {
      setErr("That doesn't look like a cURL command.");
      return;
    }
    setRequest(parsed);
    setOpen(false);
    setText("");
    setErr(null);
  };

  return (
    <>
      <Button variant="subtle" onClick={() => setOpen(true)} title="Import from cURL">
        <ClipboardPaste size={15} />
      </Button>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm"
          onClick={() => setOpen(false)}
        >
          <Panel className="w-[34rem] max-w-[90vw] p-4 shadow-2xl">
            <div onClick={(e) => e.stopPropagation()} className="space-y-3">
              <div className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                Import from cURL
              </div>
              <textarea
                autoFocus
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setErr(null);
                }}
                placeholder="curl 'https://api.example.com/users' -H 'Authorization: Bearer …'"
                className="no-drag h-40 w-full resize-none rounded-lg border border-slate-200 bg-white p-2 font-mono text-xs text-slate-800 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100"
                spellCheck={false}
              />
              {err && <div className="text-xs text-rose-500">{err}</div>}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button variant="primary" onClick={doImport}>
                  Import
                </Button>
              </div>
            </div>
          </Panel>
        </div>
      )}
    </>
  );
}

function CopyAsControl() {
  const request = useStore((s) => s.request);
  const GENERATORS = request.mode === "grpc" ? GRPC_GENERATORS : ALL_GENERATORS;
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [viewer, setViewer] = useState<string | null>(null);

  const copy = async (id: string, gen: (r: typeof request) => string) => {
    try {
      await navigator.clipboard.writeText(gen(request));
      setCopied(id);
      setTimeout(() => setCopied(null), 1200);
    } catch {
      /* clipboard unavailable */
    }
    setOpen(false);
  };

  return (
    <div className="relative">
      <Button variant="subtle" onClick={() => setOpen((o) => !o)} title="Code snippet (copy as cURL, Python, Go…)">
        <Code2 size={15} />
      </Button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute right-0 z-50 mt-1 max-h-[70vh] w-56 overflow-auto rounded-lg border border-slate-200 bg-white p-1 shadow-xl dark:border-white/10 dark:bg-[#141925]">
            <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Copy as
            </div>
            {GENERATORS.map((g) => (
              <button
                key={g.id}
                onClick={() => copy(g.id, g.gen)}
                className="no-drag flex w-full items-center justify-between rounded-md px-3 py-1.5 text-left text-xs text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-white/[0.06]"
              >
                {g.label}
                {copied === g.id && <Check size={13} className="text-emerald-500" />}
              </button>
            ))}
            <div className="my-1 border-t border-slate-100 dark:border-white/[0.06]" />
            <button
              onClick={() => {
                setViewer(GENERATORS[0].id);
                setOpen(false);
              }}
              className="no-drag w-full rounded-md px-3 py-1.5 text-left text-xs text-indigo-500 transition hover:bg-slate-100 dark:hover:bg-white/[0.06]"
            >
              Show code…
            </button>
          </div>
        </>
      )}
      {viewer && <CodeSnippetModal initial={viewer} onClose={() => setViewer(null)} />}
    </div>
  );
}

const SNIPPET_LANG: Record<string, BodyLang> = { fetch: "javascript", axios: "javascript" };

/** Postman's code-snippet view: pick a language, read the code, copy it. */
function CodeSnippetModal({ initial, onClose }: { initial: string; onClose: () => void }) {
  const request = useStore((s) => s.request);
  const GENERATORS = request.mode === "grpc" ? GRPC_GENERATORS : ALL_GENERATORS;
  const [id, setId] = useState(initial);
  const [copied, setCopied] = useState(false);
  const gen = GENERATORS.find((g) => g.id === id) ?? GENERATORS[0];
  const code = useMemo(() => gen.gen(request), [gen, request]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <BodyPortal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm" onClick={onClose}>
        <Panel className="flex h-[32rem] w-[48rem] max-w-[94vw] flex-col gap-3 p-4 shadow-2xl">
          <div onClick={(e) => e.stopPropagation()} className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">Code snippet</span>
              <select
                value={id}
                onChange={(e) => setId(e.target.value)}
                aria-label="Language"
                className="ml-2 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-[#141922] dark:text-slate-200"
              >
                {GENERATORS.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.label}
                  </option>
                ))}
              </select>
              <span className="ml-auto text-[11px] text-slate-400">{"{{variables}}"} stay as written</span>
              <Button
                variant="primary"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(code);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1200);
                  } catch {
                    /* clipboard unavailable */
                  }
                }}
              >
                {copied ? <Check size={13} /> : null} {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <Panel className="min-h-0 flex-1 overflow-hidden">
              <CodeEditor readOnly searchable value={code} lang={SNIPPET_LANG[id] ?? "text"} />
            </Panel>
          </div>
        </Panel>
      </div>
    </BodyPortal>
  );
}

/** HTTP method: the standard ones, plus any custom token (PURGE, PROPFIND,
 *  LINK…) typed via "Custom…". A custom method in use stays in the list. */
function MethodPicker({ value, onChange, title }: { value: string; onChange: (m: string) => void; title?: string }) {
  const [custom, setCustom] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const options = METHODS.includes(value) || !value ? METHODS : [...METHODS, value];
  const commit = () => {
    const m = draft.trim().toUpperCase();
    setCustom(false);
    if (m) onChange(m);
  };
  useEffect(() => {
    if (custom) inputRef.current?.focus();
  }, [custom]);

  if (custom) {
    return (
      <input
        ref={inputRef}
        value={draft}
        // RFC 9110 method token characters only.
        onChange={(e) => setDraft(e.target.value.replace(/[^A-Za-z0-9!#$%&'*+.^_`|~-]/g, "").toUpperCase())}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") setCustom(false);
        }}
        placeholder="METHOD"
        aria-label="Custom HTTP method"
        spellCheck={false}
        className="no-drag w-28 border-r border-slate-200 bg-transparent px-3 font-mono text-sm font-bold text-slate-700 outline-none placeholder:font-sans placeholder:font-normal placeholder:text-slate-400 dark:border-white/10 dark:text-slate-200"
      />
    );
  }
  return (
    <select
      value={value}
      onChange={(e) => {
        if (e.target.value === "__custom") {
          setDraft(METHODS.includes(value) ? "" : value);
          setCustom(true);
        } else onChange(e.target.value);
      }}
      title={title}
      aria-label="HTTP method"
      className={cx(
        "no-drag cursor-pointer border-r border-slate-200 bg-transparent px-3 text-sm font-bold outline-none dark:border-white/10",
        methodColor(value),
      )}
    >
      {options.map((m) => (
        <option key={m} value={m} className="text-slate-900">
          {m}
        </option>
      ))}
      <option value="__custom" className="text-slate-500">
        Custom…
      </option>
    </select>
  );
}
