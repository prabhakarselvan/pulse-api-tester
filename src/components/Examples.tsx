import { useEffect, useMemo, useRef, useState } from "react";
import { BookmarkPlus, Check, FileText, Trash2, X } from "lucide-react";
import { useStore } from "../store";
import type { CollectionItem, HttpResponse, SavedExample } from "../lib/types";
import { detectLang, formatBytes, maybePretty, methodColor, statusColor } from "../lib/format";
import { CodeEditor } from "./CodeEditor";
import { AnchoredPanel, BodyPortal, Button, IconButton, Panel, cx } from "./ui";

const MAX_EXAMPLE_BODY = 2 * 1024 * 1024;

const uid = () =>
  typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2);

function findItem(items: CollectionItem[], id: string): CollectionItem | undefined {
  for (const it of items) {
    if (it.id === id) return it;
    const hit = it.children?.length ? findItem(it.children, id) : undefined;
    if (hit) return hit;
  }
  return undefined;
}

/** Status-bar action: keep this response as an example of the collection
 *  request the tab came from. */
export function SaveExampleButton({ res }: { res: HttpResponse }) {
  const source = useStore((s) => s.collectionSource);
  const collections = useStore((s) => s.collections);
  const request = useStore((s) => s.request);
  const updateItem = useStore((s) => s.updateCollectionItem);
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const item = source ? findItem(collections.find((c) => c.id === source.collectionId)?.items ?? [], source.itemId) : undefined;
  if (!source || !item || item.kind !== "request") return null;

  const save = async () => {
    if (res.body.length > MAX_EXAMPLE_BODY) {
      setError("This body is over 2 MB — too big to keep as an example.");
      return;
    }
    const ex: SavedExample = {
      id: uid(),
      name: name.trim() || `${res.status} ${res.statusText}`.trim(),
      request: structuredClone(request),
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
      body: res.body,
      contentType: res.contentType ?? null,
      savedAt: Date.now(),
    };
    await updateItem(source.collectionId, source.itemId, { examples: [...(item.examples ?? []), ex] });
    setOpen(false);
    setDone(true);
    setTimeout(() => setDone(false), 1500);
  };

  return (
    <>
      <IconButton
        ref={anchor}
        onClick={() => {
          setName(`${res.status} ${res.statusText}`.trim());
          setError(null);
          setOpen((o) => !o);
        }}
        aria-label="Save as example"
        title={`Save this response as an example of “${source.itemName}”`}
      >
        {done ? <Check size={14} className="text-emerald-500" /> : <BookmarkPlus size={14} />}
      </IconButton>
      {open && (
        <AnchoredPanel anchor={anchor.current} onClose={() => setOpen(false)}>
          <div className="w-72 space-y-2 rounded-lg border border-slate-200 bg-white p-3 text-xs shadow-xl dark:border-white/10 dark:bg-[#141922]">
            <div className="font-semibold text-slate-700 dark:text-slate-200">Save as example</div>
            <p className="text-[11px] text-slate-400">
              Kept with “{source.itemName}” in {source.collectionName}. Expand the request in Collections to see it.
            </p>
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void save();
                if (e.key === "Escape") setOpen(false);
              }}
              aria-label="Example name"
              className="w-full rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100"
            />
            {error && <div className="text-[11px] text-rose-500">{error}</div>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button variant="primary" onClick={save}>
                Save
              </Button>
            </div>
          </div>
        </AnchoredPanel>
      )}
    </>
  );
}

/** Example rows under a request in the collection tree. */
export function ExampleList({
  collectionId,
  item,
  depth,
}: {
  collectionId: string;
  item: CollectionItem;
  depth: number;
}) {
  const [viewing, setViewing] = useState<SavedExample | null>(null);
  return (
    <>
      {(item.examples ?? []).map((ex) => (
        <button
          key={ex.id}
          onClick={() => setViewing(ex)}
          style={{ paddingLeft: `${depth * 14 + 12}px` }}
          className="flex w-full items-center gap-2 py-1 pr-2 text-left transition hover:bg-slate-100 dark:hover:bg-white/[0.03]"
          title="Open this example"
        >
          <FileText size={12} className="shrink-0 text-slate-400" />
          <span className="min-w-0 flex-1 truncate text-[11px] text-slate-500 dark:text-slate-400">{ex.name}</span>
          <span className={cx("shrink-0 font-mono text-[10px] font-semibold", statusColor(ex.status))}>{ex.status}</span>
        </button>
      ))}
      {viewing && (
        <ExampleModal
          collectionId={collectionId}
          item={item}
          example={viewing}
          onClose={() => setViewing(null)}
        />
      )}
    </>
  );
}

function ExampleModal({
  collectionId,
  item,
  example,
  onClose,
}: {
  collectionId: string;
  item: CollectionItem;
  example: SavedExample;
  onClose: () => void;
}) {
  const updateItem = useStore((s) => s.updateCollectionItem);
  const [name, setName] = useState(example.name);
  const [armed, setArmed] = useState(false);
  const [tab, setTab] = useState<"body" | "headers" | "request">("body");
  const lang = detectLang(example.contentType);
  const body = useMemo(() => maybePretty(example.body, lang), [example.body, lang]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const examples = item.examples ?? [];
  const rename = async () => {
    const clean = name.trim();
    if (!clean || clean === example.name) return;
    await updateItem(collectionId, item.id, { examples: examples.map((e) => (e.id === example.id ? { ...e, name: clean } : e)) });
  };
  const remove = async () => {
    if (!armed) {
      setArmed(true);
      setTimeout(() => setArmed(false), 3000);
      return;
    }
    await updateItem(collectionId, item.id, { examples: examples.filter((e) => e.id !== example.id) });
    onClose();
  };

  return (
    <BodyPortal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm" onClick={onClose}>
        <Panel className="flex h-[34rem] w-[52rem] max-w-[94vw] flex-col overflow-hidden p-0 shadow-2xl">
          <div onClick={(e) => e.stopPropagation()} className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center gap-2 border-b border-slate-200 px-4 py-2.5 dark:border-white/[0.08]">
              <FileText size={14} className="shrink-0 text-indigo-400" />
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                onBlur={rename}
                onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
                aria-label="Example name"
                className="min-w-0 flex-1 rounded bg-transparent px-1 text-sm font-semibold text-slate-800 outline-none hover:bg-slate-100 focus:bg-slate-100 dark:text-slate-100 dark:hover:bg-white/[0.04] dark:focus:bg-white/[0.04]"
              />
              <span className={cx("font-mono text-sm font-bold", statusColor(example.status))}>
                {example.status} {example.statusText}
              </span>
              <IconButton onClick={remove} title={armed ? "Click again to delete this example" : "Delete example"} className={armed ? "bg-rose-500/10" : undefined}>
                <Trash2 size={14} className={armed ? "text-rose-500" : undefined} />
              </IconButton>
              <IconButton onClick={onClose} aria-label="Close">
                <X size={14} />
              </IconButton>
            </div>
            <div className="flex items-center gap-2 px-4 py-2 text-xs text-slate-500">
              <span className={cx("font-mono font-bold", methodColor(example.request.method))}>{example.request.method}</span>
              <span className="min-w-0 flex-1 truncate font-mono">{example.request.url}</span>
              <span className="shrink-0 text-slate-400">
                {formatBytes(new TextEncoder().encode(example.body).length)} · saved {new Date(example.savedAt).toLocaleString()}
              </span>
            </div>
            <div className="flex gap-1 px-4">
              {(["body", "headers", "request"] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  className={cx(
                    "rounded-md px-3 py-1 text-xs font-medium transition",
                    tab === t ? "bg-slate-100 text-slate-900 dark:bg-white/10 dark:text-white" : "text-slate-500 hover:text-slate-700 dark:text-slate-400",
                  )}
                >
                  {t === "body" ? "Body" : t === "headers" ? `Headers (${example.headers.length})` : "Request"}
                </button>
              ))}
            </div>
            <div className="min-h-0 flex-1 p-4 pt-2">
              {tab === "body" && (
                <Panel className="h-full overflow-hidden">
                  <CodeEditor readOnly searchable value={body} lang={lang} />
                </Panel>
              )}
              {tab === "headers" && (
                <div className="h-full overflow-auto rounded-lg border border-slate-200 dark:border-white/[0.07]">
                  {example.headers.map((h, i) => (
                    <div key={i} className="flex gap-3 border-b border-slate-100 px-3 py-1.5 text-xs last:border-0 dark:border-white/[0.05]">
                      <span className="w-1/3 shrink-0 truncate font-mono text-slate-600 dark:text-slate-300">{h.key}</span>
                      <span className="min-w-0 flex-1 break-all font-mono text-slate-500 dark:text-slate-400">{h.value}</span>
                    </div>
                  ))}
                </div>
              )}
              {tab === "request" && (
                <Panel className="h-full overflow-hidden">
                  <CodeEditor
                    readOnly
                    value={JSON.stringify(
                      {
                        method: example.request.method,
                        url: example.request.url,
                        headers: example.request.headers.filter((h) => h.enabled),
                        body: example.request.body.mode === "none" ? undefined : example.request.body,
                      },
                      null,
                      2,
                    )}
                    lang="json"
                  />
                </Panel>
              )}
            </div>
          </div>
        </Panel>
      </div>
    </BodyPortal>
  );
}
