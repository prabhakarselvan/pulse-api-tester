import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Check, Copy, Download, Filter, Radio, Search } from "lucide-react";
import { openSearchPanel } from "@codemirror/search";
import type { EditorView } from "@codemirror/view";
import { save } from "@tauri-apps/plugin-dialog";
import { setPdfPreview, setVisualization, writeFile } from "../lib/api";
import { renderVisualizerHtml, visualizationUrl } from "../lib/visualizer";
import { queryJsonPath } from "../lib/jsonpath";
import { useStore, type ResponseTab, type BodyView } from "../store";
import type { HttpResponse, KeyValue } from "../lib/types";
import { parseSoapFault, type SoapFault } from "../lib/soap";
import {
  detectLang,
  formatBytes,
  formatMs,
  isImageType,
  maybePretty,
  statusColor,
} from "../lib/format";
import { CodeEditor } from "./CodeEditor";
import { explainError } from "../lib/netErrors";
import { SetVariableFromSelection, type TextSelection } from "./SetVariable";
import { SaveExampleButton } from "./Examples";
import { NetworkPanel } from "./NetworkPanel";
import { FlowPanel } from "./FlowPanel";
import { WirePanel } from "./WirePanel";
import { DiffPanel } from "./DiffPanel";
import { JsonTree } from "./JsonTree";
import { SecurityPanel } from "./SecurityPanel";
import { ProfilePanel } from "./ProfilePanel";
import { TestsPanel } from "./TestsPanel";
import {
  cx,
  EmptyState,
  IconButton,
  Panel,
  Segmented,
  type SegOption,
} from "./ui";

export function ResponsePanel() {
  const response = useStore((s) => s.response);
  const error = useStore((s) => s.error);
  const loading = useStore((s) => s.loading);
  const responseTab = useStore((s) => s.responseTab);
  const setResponseTab = useStore((s) => s.setResponseTab);
  const testResults = useStore((s) => s.testResults);
  const diffArmed = useStore((s) => s.diffBaseline != null);
  const hasViz = useStore((s) => s.visualizer != null);

  const cookieCount = response
    ? response.headers.filter((h) => h.key.toLowerCase() === "set-cookie").length
    : 0;

  const tabs: SegOption<ResponseTab>[] = [
    { value: "body", label: "Body" },
    ...(hasViz || responseTab === "visualize" ? [{ value: "visualize" as const, label: "Visualize", badge: hasViz ? "•" : undefined }] : []),
    { value: "headers", label: "Headers", badge: response?.headers.length || undefined },
    { value: "cookies", label: "Cookies", badge: cookieCount || undefined },
    { value: "network", label: "Network" },
    { value: "flow", label: "Flow" },
    { value: "wire", label: "Wire" },
    { value: "diff", label: "Diff", badge: diffArmed ? "A" : undefined },
    { value: "security", label: "Security" },
    { value: "profile", label: "Profile" },
    {
      value: "tests",
      label: "Tests",
      badge: testResults.length
        ? `${testResults.filter((t) => t.passed && !t.skipped).length}/${testResults.filter((t) => !t.skipped).length}`
        : undefined,
    },
  ];

  const content = () => {
    // Profiler + tests work even before/without a response (e.g. show logs).
    if (responseTab === "profile") return <ProfilePanel />;
    if (responseTab === "tests") return <TestsPanel />;
    if (responseTab === "diff") return <DiffPanel />;
    if (responseTab === "visualize") return <VisualizePanel />;
    if (loading) return <LoadingState />;
    if (error) return <ErrorState error={error} />;
    if (!response)
      return (
        <EmptyState
          icon={<Radio size={40} strokeWidth={1.3} />}
          title="No response yet"
          subtitle="Enter a URL and hit Send (⌘↵) to see the response and the full network timeline."
        />
      );
    switch (responseTab) {
      case "body":
        return <ResponseBody res={response} />;
      case "headers":
        return <HeaderTable items={response.headers} />;
      case "cookies":
        return <CookieTable headers={response.headers} />;
      case "network":
        return <NetworkPanel res={response} />;
      case "flow":
        return <FlowPanel res={response} />;
      case "wire":
        return <WirePanel res={response} />;
      case "security":
        return <SecurityPanel res={response} />;
      default:
        return null;
    }
  };

  return (
    <div className="flex h-full flex-col">
      {response && <StatusBar res={response} />}
      <div className="overflow-x-auto px-3 py-2">
        <Segmented options={tabs} value={responseTab} onChange={setResponseTab} compact />
      </div>
      <div className="min-h-0 flex-1 fade-in">{content()}</div>
    </div>
  );
}

function extForContentType(ct: string | null | undefined): string {
  const c = (ct || "").toLowerCase();
  if (c.includes("json")) return ".json";
  if (c.includes("html")) return ".html";
  if (c.includes("xml")) return ".xml";
  if (c.includes("csv")) return ".csv";
  if (c.includes("javascript")) return ".js";
  if (c.includes("image/png")) return ".png";
  if (c.includes("image/jpeg")) return ".jpg";
  if (c.includes("image/gif")) return ".gif";
  if (c.includes("image/svg")) return ".svg";
  if (c.includes("image/webp")) return ".webp";
  if (c.includes("pdf")) return ".pdf";
  if (c.includes("octet-stream")) return ".bin";
  if (c.includes("text/plain")) return ".txt";
  return "";
}

function StatusBar({ res }: { res: HttpResponse }) {
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(res.body);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* clipboard may be unavailable */
    }
  };
  const saveToFile = async () => {
    try {
      const path = await save({ defaultPath: `response${extForContentType(res.contentType)}` });
      if (!path) return;
      // Binary/image responses come back as base64; text responses as a string.
      const binary = !!res.bodyBase64 && (isImageType(res.contentType) || !res.body);
      if (binary && res.bodyBase64) {
        await writeFile(path, res.bodyBase64, true);
      } else {
        await writeFile(path, res.body, false);
      }
      setSaved(true);
      setTimeout(() => setSaved(false), 1200);
    } catch {
      /* dialog cancelled or write failed */
    }
  };
  return (
    <div className="flex items-center gap-4 border-b border-slate-200 px-4 py-2 dark:border-white/[0.08]">
      <span className={`font-mono text-sm font-bold ${statusColor(res.status)}`}>
        {res.status} {res.statusText}
      </span>
      <Metric label="time" value={formatMs(res.timings.totalMs)} />
      <SizeMetric res={res} />
      {res.contentType && (
        <span className="truncate text-xs text-slate-400 dark:text-slate-500">
          {res.contentType.split(";")[0]}
        </span>
      )}
      <div className="ml-auto flex items-center gap-1">
        <SaveExampleButton res={res} />
        <IconButton onClick={saveToFile} aria-label="Save response to file" title="Save response to file">
          {saved ? <Check size={14} className="text-emerald-500" /> : <Download size={14} />}
        </IconButton>
        <IconButton onClick={copy} aria-label="Copy body" title="Copy body">
          {copied ? <Check size={14} className="text-emerald-500" /> : <Copy size={14} />}
        </IconButton>
      </div>
    </div>
  );
}

const utf8Len = (s: string) => new TextEncoder().encode(s).length;

/** Size in the status bar; hover or focus for the headers/body breakdown. */
function SizeMetric({ res }: { res: HttpResponse }) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const show = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    setPos({ left: Math.min(r.left, window.innerWidth - 270), top: r.bottom + 6 });
  };
  const respHeaders = res.rawResponseHead ? utf8Len(res.rawResponseHead) + 2 : 0;
  const encoding = res.headers.find((h) => h.key.toLowerCase() === "content-encoding")?.value;
  const wireBody = res.network?.responseSizeBytes ?? res.bodySizeBytes;
  // Request sizes from the raw request as sent: head, then the body (binary
  // bodies appear as "<N bytes of binary data>").
  const raw = res.rawRequest ?? "";
  const headEnd = raw.indexOf("\r\n\r\n");
  const reqHeaders = headEnd >= 0 ? utf8Len(raw.slice(0, headEnd)) + 4 : utf8Len(raw);
  const bodyPart = headEnd >= 0 ? raw.slice(headEnd + 4) : "";
  const binary = /^<(\d+) bytes of binary data>$/.exec(bodyPart);
  const reqBody = binary ? Number(binary[1]) : utf8Len(bodyPart);
  const reqTotal = raw ? reqHeaders + reqBody : 0;
  const row = (label: string, value: string, sub?: boolean) => (
    <div className={cx("flex justify-between gap-6", sub ? "pl-3 text-slate-500 dark:text-slate-400" : "font-medium text-slate-700 dark:text-slate-200")}>
      <span>{label}</span>
      <span className="font-mono tabular-nums">{value}</span>
    </div>
  );
  return (
    <>
      <button
        type="button"
        onMouseEnter={(e) => show(e.currentTarget)}
        onMouseLeave={() => setPos(null)}
        onFocus={(e) => show(e.currentTarget)}
        onBlur={() => setPos(null)}
        className="no-drag cursor-default rounded text-xs text-slate-500 underline decoration-dotted underline-offset-2 dark:text-slate-400"
        aria-label={`Response size ${formatBytes(res.bodySizeBytes)}. Details on hover.`}
      >
        <span className="text-slate-400 dark:text-slate-500">size </span>
        <span className="font-medium text-slate-700 dark:text-slate-200">{formatBytes(res.bodySizeBytes)}</span>
      </button>
      {pos &&
        createPortal(
          <div
            role="tooltip"
            style={{ position: "fixed", left: pos.left, top: pos.top }}
            className="z-50 w-64 space-y-1 rounded-lg border border-slate-200 bg-white p-3 text-xs shadow-xl dark:border-white/10 dark:bg-[#141922]"
          >
            {row("Response", formatBytes(respHeaders + wireBody))}
            {row("Headers", formatBytes(respHeaders), true)}
            {row("Body", formatBytes(res.bodySizeBytes), true)}
            {encoding && wireBody !== res.bodySizeBytes && row(`Body on the wire (${encoding})`, formatBytes(wireBody), true)}
            {reqTotal > 0 && (
              <div className="mt-1.5 space-y-1 border-t border-slate-100 pt-1.5 dark:border-white/[0.06]">
                {row("Request", formatBytes(reqTotal))}
                {row("Headers", formatBytes(reqHeaders), true)}
                {row("Body", formatBytes(reqBody), true)}
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <span className="text-xs text-slate-500 dark:text-slate-400">
      {label} <span className="font-mono text-slate-700 dark:text-slate-200">{value}</span>
    </span>
  );
}

function ResponseBody({ res }: { res: HttpResponse }) {
  const bodyView = useStore((s) => s.bodyView);
  const setBodyView = useStore((s) => s.setBodyView);
  const lang = detectLang(res.contentType);
  const isImage = isImageType(res.contentType);
  const viewRef = useRef<EditorView | null>(null);
  // Selected text in the body offers "Set as variable".
  const [sel, setSel] = useState<TextSelection | null>(null);
  const dismissSel = useCallback(() => setSel(null), []);
  const openFind = () => {
    const v = viewRef.current;
    if (v) {
      openSearchPanel(v);
      v.focus();
    }
  };

  const views: SegOption<BodyView>[] = [
    { value: "pretty", label: "Pretty" },
    { value: "raw", label: "Raw" },
    { value: "preview", label: "Preview" },
  ];
  if (lang === "json") views.splice(1, 0, { value: "tree", label: "Tree" });

  const empty = !res.body && !res.bodyBase64;
  // Above this size, skip whole-body parsing/pretty-printing (DOMParser,
  // JSON.parse+stringify, prettyXml). A decompression bomb can produce a huge
  // body; eager parsing it would freeze or OOM the webview. Raw view still works.
  const LARGE_BODY = 2 * 1024 * 1024;
  const tooLarge = res.body.length > LARGE_BODY;
  const fault = useMemo(
    () => (tooLarge ? null : parseSoapFault(res.body)),
    [res.body, tooLarge],
  );
  // If "tree" was selected on a prior JSON response but this one isn't JSON (or
  // the body is too large to parse eagerly), fall back to raw.
  // Binary bodies (images, PDF, audio…) have no text to show: open Preview.
  const binary = !res.body && !!res.bodyBase64;
  const effectiveView: BodyView = binary
    ? "preview"
    : bodyView === "tree" && (lang !== "json" || tooLarge)
      ? tooLarge
        ? "raw"
        : "pretty"
      : tooLarge && bodyView === "pretty"
        ? "raw"
        : bodyView;
  // Memoize the (potentially expensive) pretty-print so it doesn't re-run on every render.
  const prettyBody = useMemo(
    () => (effectiveView === "pretty" ? maybePretty(res.body, lang) : res.body),
    [effectiveView, res.body, lang],
  );

  // JSONPath filter (JSON responses, Pretty and Tree views).
  const canFilter = lang === "json" && !tooLarge && (effectiveView === "pretty" || effectiveView === "tree");
  const [filterOpen, setFilterOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const parsedJson = useMemo(() => {
    if (lang !== "json" || tooLarge) return undefined;
    try {
      return { v: JSON.parse(res.body) as unknown };
    } catch {
      return undefined;
    }
  }, [lang, tooLarge, res.body]);
  const filtered = useMemo(() => {
    if (!canFilter || !filterOpen || !filter.trim() || !parsedJson) return null;
    try {
      const hits = queryJsonPath(parsedJson.v, filter);
      return { text: JSON.stringify(hits, null, 2), count: hits.length };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [canFilter, filterOpen, filter, parsedJson]);
  const shownText = filtered && "text" in filtered ? filtered.text : undefined;

  return (
    <div
      className="flex h-full flex-col gap-2 px-3 pb-3"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "f" && viewRef.current) {
          e.preventDefault();
          openFind();
        }
      }}
    >
      {fault && <SoapFaultBanner fault={fault} />}
      <div className="flex items-center justify-between gap-2">
        <Segmented options={views} value={effectiveView} onChange={setBodyView} />
        <div className="flex items-center gap-1">
          {canFilter && !empty && (
            <IconButton
              onClick={() => setFilterOpen((o) => !o)}
              aria-label="Filter with JSONPath"
              aria-pressed={filterOpen}
              title="Filter the response with JSONPath"
              className={filterOpen ? "bg-indigo-500/10 text-indigo-500" : undefined}
            >
              <Filter size={14} />
            </IconButton>
          )}
          {(effectiveView === "pretty" || effectiveView === "raw") && !empty && (
            <IconButton onClick={openFind} aria-label="Find in body" title="Find in response (⌘F)">
              <Search size={14} />
            </IconButton>
          )}
        </div>
      </div>
      {canFilter && filterOpen && !empty && (
        <div className="flex items-center gap-2">
          <input
            autoFocus
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setFilterOpen(false)}
            placeholder="Filter with JSONPath, e.g. $.data[*].id or $..items[?(@.price < 10)]"
            aria-label="JSONPath filter"
            spellCheck={false}
            className="no-drag min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-xs text-slate-800 outline-none placeholder:font-sans placeholder:text-slate-400 focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100"
          />
          <span
            className={cx(
              "shrink-0 text-[11px]",
              filtered && "error" in filtered ? "text-amber-600 dark:text-amber-400" : "text-slate-400",
            )}
          >
            {!filtered ? "" : "error" in filtered ? filtered.error : `${filtered.count} match${filtered.count === 1 ? "" : "es"}`}
          </span>
        </div>
      )}
      <div className="min-h-0 flex-1">
        {empty ? (
          <EmptyState title="Empty body" subtitle="The response had no body." />
        ) : effectiveView === "tree" ? (
          <JsonTree text={shownText ?? res.body} />
        ) : effectiveView === "preview" ? (
          <Preview res={res} isImage={isImage} lang={lang} />
        ) : (
          <Panel className="h-full overflow-hidden">
            <CodeEditor
              readOnly
              searchable
              onView={(v) => (viewRef.current = v)}
              value={effectiveView === "pretty" && shownText !== undefined ? shownText : prettyBody}
              lang={effectiveView === "pretty" ? lang : "text"}
              onSelection={setSel}
            />
          </Panel>
        )}
      </div>
      <SetVariableFromSelection sel={sel} onDismiss={dismissSel} />
    </div>
  );
}

/** pm.visualizer output, rendered in an isolated, sandboxed frame. */
function VisualizePanel() {
  const viz = useStore((s) => s.visualizer);
  const [frame, setFrame] = useState<{ src?: string; srcDoc?: string; error?: string; limited?: boolean } | null>(null);

  useEffect(() => {
    if (!viz) return;
    let cancelled = false;
    setFrame(null);
    (async () => {
      let html: string;
      try {
        html = await renderVisualizerHtml(viz.template, viz.data);
      } catch (e) {
        if (!cancelled) setFrame({ error: e instanceof Error ? e.message : String(e) });
        return;
      }
      try {
        const id = await setVisualization(html);
        if (!cancelled) setFrame({ src: visualizationUrl(id) });
      } catch {
        // Outside the app (or if the protocol is unavailable): static HTML still renders.
        if (!cancelled) setFrame({ srcDoc: html, limited: true });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [viz]);

  if (!viz) {
    return (
      <EmptyState
        title="Nothing to visualize"
        subtitle="Call pm.visualizer.set(template, data) in a post-response script to render the response your way (Handlebars template)."
      />
    );
  }
  if (frame?.error) {
    return (
      <div className="p-4">
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-400">
          <div className="mb-1 font-semibold">The visualizer template has an error</div>
          <pre className="whitespace-pre-wrap font-mono text-[11px]">{frame.error}</pre>
        </div>
      </div>
    );
  }
  return (
    <div className="flex h-full flex-col gap-1.5 px-3 pb-3">
      {frame?.limited && (
        <div className="text-[11px] text-amber-600 dark:text-amber-400">
          Showing the static HTML only — scripts in the template don't run here.
        </div>
      )}
      {frame ? (
        <iframe
          title="Visualization"
          // Opaque origin: the page can run its own scripts but can't reach the app.
          sandbox="allow-scripts"
          src={frame.src}
          srcDoc={frame.srcDoc}
          className="min-h-0 w-full flex-1 rounded-lg border border-slate-200 bg-white dark:border-white/[0.08]"
        />
      ) : (
        <LoadingState />
      )}
    </div>
  );
}

function SoapFaultBanner({ fault }: { fault: SoapFault }) {
  return (
    <div className="rounded-lg border border-rose-300/60 bg-rose-50 px-3 py-2 dark:border-rose-500/30 dark:bg-rose-500/10">
      <div className="flex items-center gap-2">
        <AlertTriangle size={14} className="shrink-0 text-rose-500" />
        <span className="text-xs font-semibold text-rose-700 dark:text-rose-300">
          SOAP {fault.version} Fault
        </span>
        {fault.code && (
          <span className="rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] text-rose-600 dark:text-rose-300">
            {fault.code}
          </span>
        )}
      </div>
      {fault.message && (
        <p className="mt-1 break-words font-mono text-[11px] text-rose-700/90 dark:text-rose-200/90">
          {fault.message}
        </p>
      )}
      {fault.detail && (
        <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] text-rose-600/70 dark:text-rose-300/60">
          {fault.detail.slice(0, 600)}
        </pre>
      )}
    </div>
  );
}

function Preview({
  res,
  isImage,
  lang,
}: {
  res: HttpResponse;
  isImage: boolean;
  lang: ReturnType<typeof detectLang>;
}) {
  if (isImage && res.bodyBase64) {
    return (
      <div className="flex h-full items-center justify-center overflow-auto rounded-xl border border-slate-200 bg-[repeating-conic-gradient(#0000_0_25%,#8882_0_50%)] bg-[length:16px_16px] p-4 dark:border-white/[0.08]">
        <img
          src={`data:${res.contentType ?? "image/png"};base64,${res.bodyBase64}`}
          alt="response preview"
          className="max-h-full max-w-full object-contain"
        />
      </div>
    );
  }
  const ct = (res.contentType ?? "").split(";")[0].trim().toLowerCase();
  if (ct === "application/pdf" || ct.startsWith("audio/") || ct.startsWith("video/")) {
    return <MediaPreview res={res} kind={ct === "application/pdf" ? "pdf" : ct.startsWith("audio/") ? "audio" : "video"} />;
  }
  if (!res.body && res.bodyBase64) {
    return (
      <EmptyState
        title="Binary response"
        subtitle={`${formatBytes(res.bodySizeBytes)} of ${ct || "binary data"} — use Save response to file (top right) to open it.`}
      />
    );
  }
  if (lang === "html") {
    return (
      <iframe
        title="HTML preview"
        sandbox=""
        srcDoc={res.body}
        className="h-full w-full rounded-xl border border-slate-200 bg-white dark:border-white/[0.08]"
      />
    );
  }
  return (
    <Panel className="h-full overflow-hidden">
      <CodeEditor readOnly value={maybePretty(res.body, lang)} lang={lang} />
    </Panel>
  );
}

/** PDF (served by the app as application/pdf) and audio/video (blob URLs). */
function MediaPreview({ res, kind }: { res: HttpResponse; kind: "pdf" | "audio" | "video" }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setSrc(null);
    setError(null);
    if (!res.bodyBase64) {
      setError(`This ${kind === "pdf" ? "PDF" : kind} is too large to preview here — save it to a file to open it.`);
      return;
    }
    let revoke: string | null = null;
    let cancelled = false;
    if (kind === "pdf") {
      setPdfPreview(res.bodyBase64).then(
        (id) => !cancelled && setSrc(visualizationUrl(id)),
        (e) => !cancelled && setError(String(e)),
      );
    } else {
      const bin = atob(res.bodyBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      revoke = URL.createObjectURL(new Blob([bytes], { type: res.contentType ?? "application/octet-stream" }));
      setSrc(revoke);
    }
    return () => {
      cancelled = true;
      if (revoke) URL.revokeObjectURL(revoke);
    };
  }, [res.bodyBase64, res.contentType, kind]);

  if (error) return <EmptyState title="Can't preview this response" subtitle={error} />;
  if (!src) return <LoadingState />;
  if (kind === "pdf") {
    return (
      <iframe
        title="PDF preview"
        src={src}
        className="h-full w-full rounded-xl border border-slate-200 bg-white dark:border-white/[0.08]"
      />
    );
  }
  return (
    <div className="flex h-full items-center justify-center rounded-xl border border-slate-200 p-4 dark:border-white/[0.08]">
      {kind === "audio" ? (
        <audio controls src={src} className="w-full max-w-xl" aria-label="Audio response" />
      ) : (
        <video controls src={src} className="max-h-full max-w-full rounded-lg" aria-label="Video response" />
      )}
    </div>
  );
}

function HeaderTable({ items }: { items: KeyValue[] }) {
  if (!items.length)
    return <EmptyState title="No headers" subtitle="The response had no headers." />;
  return (
    <div className="h-full overflow-auto px-3 pb-3">
      <div className="overflow-hidden rounded-lg border border-slate-200 dark:border-white/[0.07]">
        {items.map((h, i) => (
          <div
            key={i}
            className="flex gap-3 border-b border-slate-100 px-3 py-1.5 text-xs last:border-0 dark:border-white/[0.05]"
          >
            <span className="w-56 shrink-0 break-all font-mono font-medium text-slate-600 dark:text-slate-300">
              {h.key}
            </span>
            <span className="flex-1 break-all font-mono text-slate-700 dark:text-slate-200">
              {h.value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

interface ParsedCookie {
  name: string;
  value: string;
  attrs: string;
}

function parseCookies(headers: KeyValue[]): ParsedCookie[] {
  return headers
    .filter((h) => h.key.toLowerCase() === "set-cookie")
    .map((h) => {
      const parts = h.value.split(";");
      const [name, ...rest] = parts[0].split("=");
      return {
        name: name.trim(),
        value: rest.join("=").trim(),
        attrs: parts.slice(1).map((p) => p.trim()).join(" · "),
      };
    });
}

function CookieTable({ headers }: { headers: KeyValue[] }) {
  const cookies = parseCookies(headers);
  if (!cookies.length)
    return (
      <EmptyState title="No cookies" subtitle="No Set-Cookie headers in the response." />
    );
  return (
    <div className="h-full overflow-auto px-3 pb-3">
      <div className="overflow-hidden rounded-lg border border-slate-200 dark:border-white/[0.07]">
        {cookies.map((c, i) => (
          <div
            key={i}
            className="border-b border-slate-100 px-3 py-2 text-xs last:border-0 dark:border-white/[0.05]"
          >
            <div className="flex gap-2">
              <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">
                {c.name}
              </span>
              <span className="break-all font-mono text-slate-500 dark:text-slate-400">
                = {c.value}
              </span>
            </div>
            {c.attrs && (
              <div className="mt-0.5 text-[11px] text-slate-400 dark:text-slate-500">
                {c.attrs}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function LoadingState() {
  return (
    <div className="flex h-full flex-col">
      <div className="h-0.5 w-full overflow-hidden bg-slate-100 dark:bg-white/[0.06]">
        <div className="sweep h-full w-1/4 bg-indigo-500" />
      </div>
      <EmptyState
        icon={<Radio size={40} strokeWidth={1.3} className="animate-pulse" />}
        title="Sending request…"
        subtitle="Resolving DNS, connecting, and measuring every phase."
      />
    </div>
  );
}

function ErrorState({ error }: { error: string }) {
  const ex = explainError(error);
  return (
    <EmptyState
      icon={<AlertTriangle size={40} strokeWidth={1.3} className="text-rose-400" />}
      title={ex ? ex.title : "Request failed"}
      subtitle={ex ? ex.hint : error}
    >
      {ex && (
        <details className="max-w-md text-left text-[11px] text-slate-400">
          <summary className="cursor-pointer">Details</summary>
          <pre className="mt-1 whitespace-pre-wrap break-all font-mono">{error}</pre>
        </details>
      )}
    </EmptyState>
  );
}
