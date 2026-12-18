import { lazy, Suspense, useMemo, useRef, useState } from "react";
import { FileCode2, FolderOpen, Loader2, Plus, Trash2, X } from "lucide-react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { useStore } from "../store";
import { RAW_MODES, type Body, type BodyMode, type MultipartField } from "../lib/types";
import { emptyMultipart } from "../lib/samples";
import { beautifyJson, beautifyXml, type BodyLang } from "../lib/format";
import { fetchWsdl } from "../lib/api";
import { wsdlToCollection } from "../lib/wsdlImport";
import { sampleFilePath } from "../lib/platform";
import {
  emptyEnvelope,
  parseWsdl,
  switchEnvelopeVersion,
  type SoapVersion,
  type WsdlOperation,
} from "../lib/soap";
import { CodeEditor } from "./CodeEditor";
import { useVarIndex } from "./useVarIndex";
import { VarAutocomplete } from "./VarAutocomplete";
import { DYNAMIC_VARS } from "../lib/vars";

const DYNAMIC_VAR_NAMES = [...DYNAMIC_VARS];
import {
  Button,
  EmptyState,
  IconButton,
  KeyValueEditor,
  Panel,
  Segmented,
  Select,
  TextInput,
  cx,
  type SegOption,
  useEscapeKey,
} from "./ui";

// Postman's body tabs (plus SOAP). "raw" covers JSON / Text / XML / HTML /
// JavaScript, picked with the type menu beside the tabs.
type BodyTab = "none" | "multipart" | "form" | "raw" | "binary" | "graphql" | "soap";
const TAB_OPTIONS: SegOption<BodyTab>[] = [
  { value: "none", label: "none" },
  { value: "multipart", label: "form-data" },
  { value: "form", label: "x-www-form-urlencoded" },
  { value: "raw", label: "raw" },
  { value: "binary", label: "binary" },
  { value: "graphql", label: "GraphQL" },
  { value: "soap", label: "SOAP" },
];
const RAW_TYPES: { value: BodyMode; label: string }[] = [
  { value: "json", label: "JSON" },
  { value: "text", label: "Text" },
  { value: "xml", label: "XML" },
  { value: "html", label: "HTML" },
  { value: "javascript", label: "JavaScript" },
];
const RAW_PLACEHOLDER: Record<string, string> = {
  json: '{\n  "key": "value"\n}',
  text: "Raw body…",
  xml: '<?xml version="1.0" encoding="UTF-8"?>\n<root>\n  <item>value</item>\n</root>',
  html: "<!doctype html>\n<p>Hello</p>",
  javascript: "// JavaScript body",
};
const isRaw = (m: BodyMode) => (RAW_MODES as readonly string[]).includes(m);
const tabOf = (m: BodyMode): BodyTab => (isRaw(m) ? "raw" : (m as BodyTab));

// GraphQL tooling (parser, schema, editor support) loads only when used.
const GraphQLBody = lazy(() => import("./GraphQLBody"));

/** Ask for one file on disk; null if the user cancels. */
async function pickFile(): Promise<string | null> {
  const sel = await openFileDialog({ multiple: false, directory: false });
  return typeof sel === "string" ? sel : null;
}

export function BodyEditor() {
  const varIndex = useVarIndex();
  // {{ suggestions for form fields: defined variables, then dynamic ones.
  const varSuggestions = useMemo(() => [...varIndex.names, ...DYNAMIC_VAR_NAMES], [varIndex]);
  const body = useStore((s) => s.request.body);
  const method = useStore((s) => s.request.method);
  const patch = useStore((s) => s.patch);
  const [beautifyMsg, setBeautifyMsg] = useState<{ text: string; ok: boolean } | null>(null);
  // Remember the raw type so leaving "raw" and coming back keeps JSON/XML/…
  const lastRaw = useRef<BodyMode>(isRaw(body.mode) ? body.mode : "json");
  if (isRaw(body.mode)) lastRaw.current = body.mode;

  const setBody = (partial: Partial<Body>) =>
    patch({ body: { ...body, ...partial } });

  const selectTab = (t: BodyTab) => selectMode(t === "raw" ? lastRaw.current : t);

  const selectMode = (m: BodyMode) => {
    if (m === "soap") {
      // The SOAP envelope lives in its own field (never `raw`), so switching
      // modes preserves a JSON/text body. Scaffold a blank envelope on first use.
      const soapEnvelope = body.soapEnvelope.trim()
        ? body.soapEnvelope
        : emptyEnvelope(body.soapVersion);
      patch({
        body: { ...body, mode: m, soapEnvelope },
        method: method === "GET" ? "POST" : method,
      });
    } else {
      setBody({ mode: m });
    }
  };

  const beautify = async () => {
    if (body.mode === "graphql") {
      const { formatQuery } = await import("../lib/gqlSchema");
      let raw = body.raw;
      let queryErr: string | null = null;
      if (raw.trim()) {
        try {
          raw = formatQuery(raw);
        } catch (e) {
          queryErr = e instanceof Error ? e.message : String(e);
        }
      }
      const v = body.graphqlVariables.trim() ? beautifyJson(body.graphqlVariables) : { ok: true as const, text: body.graphqlVariables };
      setBody({ raw, graphqlVariables: v.ok ? v.text : body.graphqlVariables });
      setBeautifyMsg(
        queryErr
          ? { text: queryErr.startsWith("Can't") ? queryErr : `Query has a syntax error: ${queryErr}`, ok: false }
          : v.ok
            ? { text: "Formatted", ok: true }
            : { text: "Query formatted; variables aren't valid JSON", ok: false },
      );
    } else if (body.mode === "soap") {
      const r = beautifyXml(body.soapEnvelope);
      if (r.ok) setBody({ soapEnvelope: r.text });
      setBeautifyMsg(r.ok ? { text: "Formatted", ok: true } : { text: "Invalid XML", ok: false });
    } else if (body.mode === "xml" || body.mode === "html") {
      // HTML formats only when it's well-formed markup (XHTML-style).
      const r = beautifyXml(body.raw);
      if (r.ok) setBody({ raw: r.text });
      setBeautifyMsg(
        r.ok
          ? { text: "Formatted", ok: true }
          : { text: body.mode === "xml" ? "Invalid XML" : "Can't format: not well-formed markup", ok: false },
      );
    } else {
      const r = beautifyJson(body.raw);
      if (r.ok) setBody({ raw: r.text });
      setBeautifyMsg(r.ok ? { text: "Formatted", ok: true } : { text: "Invalid JSON", ok: false });
    }
    setTimeout(() => setBeautifyMsg(null), body.mode === "graphql" ? 4000 : 1600);
  };

  const canBeautify = ["json", "xml", "html", "graphql", "soap"].includes(body.mode);

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented options={TAB_OPTIONS} value={tabOf(body.mode)} onChange={selectTab} />
          {isRaw(body.mode) && (
            <Select
              value={body.mode}
              onChange={(e) => selectMode(e.target.value as BodyMode)}
              aria-label="Raw body type"
              className="py-1 text-xs"
            >
              {RAW_TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </Select>
          )}
        </div>
        {canBeautify && (
          <div className="flex items-center gap-2">
            {beautifyMsg && (
              <span
                className={cx(
                  "text-[11px]",
                  beautifyMsg.ok ? "text-emerald-500" : "text-rose-500",
                )}
              >
                {beautifyMsg.text}
              </span>
            )}
            <Button variant="ghost" className="text-xs" onClick={() => void beautify()}>
              Beautify
            </Button>
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1">
        {body.mode === "none" && (
          <EmptyState
            title="No body"
            subtitle="This request will be sent without a body."
          />
        )}

        {isRaw(body.mode) && (
          <Panel className="h-full overflow-hidden">
            <CodeEditor
              value={body.raw}
              variables={varIndex}
              searchable
              onChange={(v) => setBody({ raw: v })}
              lang={body.mode as BodyLang}
              placeholder={RAW_PLACEHOLDER[body.mode] ?? "Raw body…"}
            />
          </Panel>
        )}

        {body.mode === "form" && (
          <KeyValueEditor
            items={body.form}
            onChange={(form) => setBody({ form })}
            keyPlaceholder="field"
            valuePlaceholder="value"
            bulkEdit
            descriptions
            varSuggestions={varSuggestions}
          />
        )}

        {body.mode === "multipart" && (
          <MultipartEditor
            items={body.multipart}
            onChange={(multipart) => setBody({ multipart })}
            varSuggestions={varSuggestions}
          />
        )}

        {body.mode === "binary" && (
          <div className="space-y-2">
            <label className="text-xs font-medium text-slate-500 dark:text-slate-400" htmlFor="binary-path">
              File
            </label>
            <div className="flex items-center gap-2">
              <TextInput
                id="binary-path"
                value={body.binaryPath}
                placeholder={sampleFilePath("path/to/file.bin")}
                onChange={(e) => setBody({ binaryPath: e.target.value })}
                className="font-mono text-xs"
              />
              <Button
                variant="subtle"
                className="shrink-0 text-xs"
                onClick={async () => {
                  const p = await pickFile();
                  if (p) setBody({ binaryPath: p });
                }}
              >
                <FolderOpen size={14} /> Choose file…
              </Button>
            </div>
            <p className="text-xs text-slate-400 dark:text-slate-500">
              The file is read and sent as the raw request body.
            </p>
          </div>
        )}

        {body.mode === "graphql" && (
          <Suspense fallback={<div className="p-4 text-xs text-slate-400">Loading the GraphQL editor…</div>}>
            <GraphQLBody body={body} setBody={setBody} varIndex={varIndex} />
          </Suspense>
        )}

        {body.mode === "soap" && <SoapEditor body={body} setBody={setBody} />}
      </div>
    </div>
  );
}

const SOAP_VERSIONS: SegOption<SoapVersion>[] = [
  { value: "1.1", label: "SOAP 1.1" },
  { value: "1.2", label: "SOAP 1.2" },
];

function SoapEditor({
  body,
  setBody,
}: {
  body: Body;
  setBody: (partial: Partial<Body>) => void;
}) {
  const varIndex = useVarIndex();
  const patch = useStore((s) => s.patch);
  const [wsdlOpen, setWsdlOpen] = useState(false);

  const setVersion = (v: SoapVersion) =>
    setBody({ soapVersion: v, soapEnvelope: switchEnvelopeVersion(body.soapEnvelope, v) });

  const applyOperation = (op: WsdlOperation) => {
    setBody({
      soapVersion: op.version,
      soapAction: op.soapAction,
      soapEnvelope: op.envelope,
    });
    if (op.endpoint) patch({ url: op.endpoint });
    setWsdlOpen(false);
  };

  return (
    <div className="flex h-full flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented options={SOAP_VERSIONS} value={body.soapVersion} onChange={setVersion} />
        <Button
          variant="subtle"
          className="text-xs"
          onClick={() => setWsdlOpen(true)}
          title="Import a WSDL to scaffold the envelope"
        >
          <FileCode2 size={14} /> Import WSDL
        </Button>
        <div className="ml-auto flex items-center gap-1.5">
          <label className="text-[11px] text-slate-500 dark:text-slate-400">SOAPAction</label>
          <TextInput
            value={body.soapAction}
            onChange={(e) => setBody({ soapAction: e.target.value })}
            placeholder="urn:action"
            className="w-56 py-1 font-mono text-xs"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1">
        <Panel className="h-full overflow-hidden">
          <CodeEditor
            value={body.soapEnvelope}
            variables={varIndex}
              searchable
            onChange={(v) => setBody({ soapEnvelope: v })}
            lang="xml"
            placeholder={emptyEnvelope(body.soapVersion)}
          />
        </Panel>
      </div>
      <p className="text-[11px] text-slate-400 dark:text-slate-500">
        {body.soapVersion === "1.1"
          ? "Sends Content-Type text/xml with a SOAPAction header."
          : "Sends Content-Type application/soap+xml with the action parameter."}{" "}
        Response faults are detected automatically.
      </p>

      {wsdlOpen && <WsdlImport onClose={() => setWsdlOpen(false)} onPick={applyOperation} />}
    </div>
  );
}

function WsdlImport({
  onClose,
  onPick,
}: {
  onClose: () => void;
  onPick: (op: WsdlOperation) => void;
}) {
  const [tab, setTab] = useState<"url" | "paste">("url");
  const [url, setUrl] = useState("");
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ops, setOps] = useState<WsdlOperation[] | null>(null);
  const [service, setService] = useState("");
  const [added, setAdded] = useState<string | null>(null);
  const upsertCollection = useStore((s) => s.upsertCollection);
  const addAll = async () => {
    if (!ops) return;
    let host = "";
    try {
      host = tab === "url" ? new URL(url.trim()).host : "";
    } catch {
      /* not a URL */
    }
    const name = service || host || "SOAP service";
    try {
      await upsertCollection(wsdlToCollection(ops, name));
      setAdded(`Added “${name}” with ${ops.length} request${ops.length === 1 ? "" : "s"} to Collections.`);
    } catch (e) {
      setError(String(e));
    }
  };

  const load = async () => {
    setLoading(true);
    setError(null);
    setOps(null);
    try {
      const xml = tab === "url" ? await fetchWsdl(url.trim()) : text;
      const result = parseWsdl(xml);
      if (result.error) setError(result.error);
      else {
        setOps(result.operations);
        setService(result.serviceName ?? "");
        setAdded(null);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  useEscapeKey(onClose);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[80vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl dark:border-white/10 dark:bg-[#0f131c]"
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2.5 dark:border-white/[0.08]">
          <span className="text-sm font-semibold text-slate-700 dark:text-slate-200">
            Import WSDL
          </span>
          <IconButton onClick={onClose} aria-label="Close">
            <X size={15} />
          </IconButton>
        </div>

        <div className="space-y-3 p-4">
          <Segmented
            options={[
              { value: "url", label: "From URL" },
              { value: "paste", label: "Paste XML" },
            ]}
            value={tab}
            onChange={setTab}
          />
          {tab === "url" ? (
            <div className="flex gap-2">
              <TextInput
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") load();
                }}
                placeholder="https://example.com/service?wsdl"
                className="flex-1 font-mono text-xs"
              />
              <Button variant="primary" onClick={load} disabled={loading || !url.trim()}>
                {loading ? <Loader2 size={14} className="animate-spin" /> : "Fetch"}
              </Button>
            </div>
          ) : (
            <div className="space-y-2">
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="Paste the full WSDL XML here…"
                spellCheck={false}
                rows={6}
                className="no-drag w-full resize-y rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-[11px] text-slate-800 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/20 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100"
              />
              <Button variant="primary" onClick={load} disabled={loading || !text.trim()}>
                {loading ? <Loader2 size={14} className="animate-spin" /> : "Parse"}
              </Button>
            </div>
          )}

          {error && <div className="text-xs text-rose-500">{error}</div>}
        </div>

        {ops && (
          <div className="min-h-0 flex-1 overflow-auto border-t border-slate-200 dark:border-white/[0.08]">
            <div className="flex items-center gap-2 px-4 py-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                {ops.length} operation{ops.length === 1 ? "" : "s"} — pick one for this request
              </span>
              <button onClick={() => void addAll()} className="ml-auto text-[11px] font-medium text-indigo-500 hover:underline">
                Add all to a new collection
              </button>
            </div>
            {added && <div className="px-4 pb-2 text-[11px] text-emerald-600 dark:text-emerald-400">{added}</div>}
            {ops.map((op, i) => (
              <button
                key={`${op.name}-${i}`}
                onClick={() => onPick(op)}
                className="no-drag flex w-full items-center gap-3 border-t border-slate-100 px-4 py-2 text-left transition hover:bg-slate-50 dark:border-white/[0.05] dark:hover:bg-white/[0.03]"
              >
                <span className="font-mono text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {op.name}
                </span>
                <span className="rounded bg-slate-100 px-1.5 text-[10px] text-slate-500 dark:bg-white/10 dark:text-slate-400">
                  {op.version}
                </span>
                {op.soapAction && (
                  <span className="truncate font-mono text-[10px] text-slate-400">
                    {op.soapAction}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function MultipartEditor({
  items,
  onChange,
  varSuggestions,
}: {
  items: MultipartField[];
  onChange: (items: MultipartField[]) => void;
  varSuggestions: string[];
}) {
  const rows = [...items, emptyMultipart()];
  const [showCt, setShowCt] = useState(false);
  const [showDesc, setShowDesc] = useState(false);
  const ctVisible = showCt || items.some((r) => r.contentType);
  const descVisible = showDesc || items.some((r) => r.description);

  const update = (index: number, partial: Partial<MultipartField>) => {
    // Promote the trailing blank row on edit; update existing rows in place
    // (no mid-edit pruning) so positions and input focus stay stable.
    if (index === items.length) {
      onChange([...items, { ...emptyMultipart(), ...partial }]);
    } else {
      onChange(items.map((r, i) => (i === index ? { ...r, ...partial } : r)));
    }
  };
  const remove = (index: number) => onChange(items.filter((_, i) => i !== index));
  const cell =
    "no-drag min-w-0 bg-transparent px-1 py-1 font-mono text-xs text-slate-800 outline-none placeholder:text-slate-400 dark:text-slate-100 dark:placeholder:text-slate-600";

  return (
    <div className="space-y-1">
      {(!ctVisible || !descVisible) && (
        <div className="flex justify-end gap-3 text-[11px]">
          {!ctVisible && (
            <button onClick={() => setShowCt(true)} className="no-drag text-slate-400 transition hover:text-indigo-500 hover:underline">
              Set content types
            </button>
          )}
          {!descVisible && (
            <button onClick={() => setShowDesc(true)} className="no-drag text-slate-400 transition hover:text-indigo-500 hover:underline">
              Add descriptions
            </button>
          )}
        </div>
      )}
      <div className="overflow-hidden rounded-lg border border-slate-200 dark:border-white/[0.07]">
        {rows.map((row, i) => {
          const isBlank = i === items.length;
          return (
            <div
              key={i}
              className="flex items-center gap-2 border-b border-slate-100 px-2 py-1 last:border-0 dark:border-white/[0.05]"
            >
              <input
                type="checkbox"
                checked={row.enabled}
                disabled={isBlank}
                onChange={(e) => update(i, { enabled: e.target.checked })}
                className="no-drag h-3.5 w-3.5 shrink-0 cursor-pointer accent-indigo-500 disabled:opacity-30"
              />
              <input
                value={row.key}
                placeholder="field"
                aria-label="field"
                onChange={(e) => update(i, { key: e.target.value })}
                className={cx(cell, "flex-1")}
              />
              <Select
                value={row.kind}
                onChange={(e) => update(i, { kind: e.target.value as "text" | "file" })}
                className="py-1 text-xs"
              >
                <option value="text">Text</option>
                <option value="file">File</option>
              </Select>
              {row.kind === "text" ? (
                <VarAutocomplete
                  value={row.value}
                  onValueChange={(value) => update(i, { value })}
                  suggestions={varSuggestions}
                  placeholder="value"
                  ariaLabel="value"
                  spellCheck={false}
                  className={cx(cell, "w-full")}
                />
              ) : (
                <input
                  value={row.value}
                  placeholder="Choose a file →"
                  aria-label="file path"
                  onChange={(e) => update(i, { value: e.target.value })}
                  className={cx(cell, "flex-1")}
                />
              )}
              {row.kind === "file" && (
                <IconButton
                  onClick={async () => {
                    const p = await pickFile();
                    if (p) update(i, { value: p });
                  }}
                  aria-label="Choose file"
                  title="Choose a file"
                >
                  <FolderOpen size={13} />
                </IconButton>
              )}
              {ctVisible && (
                <input
                  value={row.contentType ?? ""}
                  placeholder={row.kind === "file" ? "auto" : "none"}
                  aria-label="Content-Type"
                  title="Content-Type of this part (blank: guessed for files, none for text)"
                  onChange={(e) => update(i, { contentType: e.target.value })}
                  className={cx(cell, "w-[20%] shrink-0")}
                />
              )}
              {descVisible && (
                <input
                  value={row.description ?? ""}
                  placeholder="Description"
                  aria-label="Description"
                  onChange={(e) => update(i, { description: e.target.value })}
                  className="no-drag w-[22%] min-w-0 shrink-0 bg-transparent px-1 py-1 text-xs text-slate-500 outline-none placeholder:text-slate-400 dark:text-slate-400 dark:placeholder:text-slate-600"
                />
              )}
              {!isBlank ? (
                <IconButton onClick={() => remove(i)} aria-label="Remove">
                  <Trash2 size={13} />
                </IconButton>
              ) : (
                <span className="inline-flex h-7 w-7 items-center justify-center text-slate-300 dark:text-slate-700">
                  <Plus size={13} />
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
