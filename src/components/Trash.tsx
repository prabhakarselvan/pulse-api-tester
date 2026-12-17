import { useCallback, useEffect, useState } from "react";
import { Folder, FileText, Layers, RotateCcw, Trash2, Variable, X } from "lucide-react";
import { useStore } from "../store";
import { deleteTrash, listTrash, type TrashEntry } from "../lib/api";
import { formatBytes, timeAgo } from "../lib/format";
import { BodyPortal, Button, EmptyState, IconButton, Panel, cx } from "./ui";

export const OPEN_TRASH_EVENT = "pulse:open-trash";

const KIND_ICON = { collection: Layers, folder: Folder, request: FileText, environment: Variable } as const;
const KIND_LABEL = { collection: "Collection", folder: "Folder", request: "Request", environment: "Environment" } as const;

/** Title of the Collections header button + the dialog it opens. */
export function TrashButton() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_TRASH_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_TRASH_EVENT, onOpen);
  }, []);
  return (
    <>
      <IconButton onClick={() => setOpen(true)} title="Trash — restore deleted collections, folders, requests and environments" aria-label="Trash">
        <Trash2 size={15} />
      </IconButton>
      {open && <TrashModal onClose={() => setOpen(false)} />}
    </>
  );
}

/** "Moved “X” to Trash · Undo" right after a delete. */
export function UndoDeleteBar() {
  const last = useStore((s) => s.lastTrashed);
  const clear = useStore((s) => s.clearLastTrashed);
  const restore = useStore((s) => s.restoreTrash);
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null);
  useEffect(() => {
    if (!last) return;
    const t = setTimeout(clear, 10_000);
    return () => clearTimeout(t);
  }, [last, clear]);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 4000);
    return () => clearTimeout(t);
  }, [note]);
  if (note) return <div role="status" className={cx("px-3 pb-1 text-[11px]", note.ok ? "text-emerald-500" : "text-rose-500")}>{note.text}</div>;
  if (!last) return null;
  return (
    <div role="status" className="mx-3 mb-1 flex items-center gap-2 rounded-md bg-slate-100 px-2 py-1 text-[11px] text-slate-600 dark:bg-white/[0.05] dark:text-slate-300">
      <span className="min-w-0 flex-1 truncate">Moved “{last.name}” to Trash.</span>
      <button
        onClick={async () => {
          try {
            setNote({ text: await restore(last.id), ok: true });
          } catch (e) {
            setNote({ text: e instanceof Error ? e.message : String(e), ok: false });
          }
        }}
        className="flex shrink-0 items-center gap-1 font-medium text-indigo-600 hover:underline dark:text-indigo-300"
      >
        <RotateCcw size={11} /> Undo
      </button>
      <button onClick={clear} aria-label="Dismiss" className="shrink-0 text-slate-400 hover:text-slate-600">
        <X size={11} />
      </button>
    </div>
  );
}

export function TrashModal({ onClose }: { onClose: () => void }) {
  const restore = useStore((s) => s.restoreTrash);
  const [entries, setEntries] = useState<TrashEntry[] | null>(null);
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null);
  const [armEmpty, setArmEmpty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(() => {
    listTrash()
      .then(setEntries)
      .catch((e) => {
        setEntries([]);
        setNote({ text: String(e), ok: false });
      });
  }, []);
  useEffect(() => {
    refresh();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [refresh, onClose]);
  useEffect(() => {
    if (!armEmpty) return;
    const t = setTimeout(() => setArmEmpty(false), 3000);
    return () => clearTimeout(t);
  }, [armEmpty]);

  const doRestore = async (e: TrashEntry) => {
    setBusy(e.id);
    try {
      setNote({ text: await restore(e.id), ok: true });
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : String(err), ok: false });
    } finally {
      setBusy(null);
      refresh();
    }
  };
  const doDelete = async (id?: string) => {
    await deleteTrash(id).catch(() => {});
    setArmEmpty(false);
    refresh();
  };

  return (
    <BodyPortal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm" onClick={onClose}>
        <Panel className="flex h-[min(32rem,88vh)] w-[40rem] max-w-[94vw] flex-col p-0 shadow-2xl">
          <div onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Trash" className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center gap-3 border-b border-slate-200 px-4 py-3 dark:border-white/[0.08]">
              <Trash2 size={14} className="text-slate-400" />
              <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">Trash</span>
              <span className="text-[11px] text-slate-400">Deleted items are kept for 30 days.</span>
              <button onClick={onClose} aria-label="Close trash" className="ml-auto rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-white/[0.06]">
                <X size={16} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto px-2 py-1.5">
              {entries === null ? null : entries.length === 0 ? (
                <EmptyState icon={<Trash2 size={28} strokeWidth={1.3} />} title="Trash is empty" subtitle="Deleted collections, folders, requests and environments show up here." />
              ) : (
                entries.map((e) => {
                  const Icon = KIND_ICON[e.kind] ?? FileText;
                  return (
                    <div key={e.id} className="group flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-slate-50 dark:hover:bg-white/[0.03]">
                      <Icon size={14} className="shrink-0 text-slate-400" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-slate-700 dark:text-slate-200">{e.name}</div>
                        <div className="truncate text-[10px] text-slate-400">
                          {KIND_LABEL[e.kind] ?? e.kind}
                          {e.collectionName && e.kind !== "collection" ? ` · from ${e.collectionName}` : ""} · deleted {timeAgo(e.deletedAt)} · {formatBytes(e.size)}
                        </div>
                      </div>
                      <Button variant="subtle" onClick={() => void doRestore(e)} disabled={busy === e.id} className="px-2 py-1 text-[11px]">
                        <RotateCcw size={11} /> Restore
                      </Button>
                      <IconButton onClick={() => void doDelete(e.id)} title="Delete forever" aria-label={`Delete ${e.name} forever`} className="opacity-0 group-hover:opacity-100">
                        <X size={13} />
                      </IconButton>
                    </div>
                  );
                })
              )}
            </div>
            <div className="flex items-center gap-2 border-t border-slate-200 px-4 py-2.5 dark:border-white/[0.08]">
              {note && <span className={cx("mr-auto truncate text-[11px]", note.ok ? "text-emerald-500" : "text-rose-500")}>{note.text}</span>}
              {!!entries?.length && (
                <Button variant="ghost" className={cx("ml-auto text-rose-500", armEmpty && "bg-rose-500/10")} onClick={() => (armEmpty ? void doDelete() : setArmEmpty(true))}>
                  {armEmpty ? "Click again to empty the trash" : "Empty trash"}
                </Button>
              )}
            </div>
          </div>
        </Panel>
      </div>
    </BodyPortal>
  );
}
