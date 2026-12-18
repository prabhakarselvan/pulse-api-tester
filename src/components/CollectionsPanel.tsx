import { createContext, useContext, useState, useRef, useEffect } from "react";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Folder,
  FolderPlus,
  Gauge,
  Pencil,
  Play,
  Plus,
  Radio,
  Settings2,
  Trash2,
  Upload,
} from "lucide-react";
import { open, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useStore, type ImportSummary } from "../store";
import { readTextFile, fetchText, writeFile } from "../lib/api";
import { backupToPostman, collectionToPostman, fileStem } from "../lib/postmanExport";
import type { Auth, Collection, CollectionItem, KeyValue } from "../lib/types";
import { methodColor, requestTag } from "../lib/format";
import { defaultAuth } from "../lib/samples";
import { AuthEditor } from "./RequestPanel";
import { CodeEditor } from "./CodeEditor";
import { insertSnippet, SnippetMenu } from "./Snippets";
import { DocsEditor } from "./Docs";
import { ExampleList } from "./Examples";
import { useSecretGuard } from "./SecretGuard";
import { TrashButton, UndoDeleteBar } from "./Trash";
import { redactCollection, redactEnvironment, redactVariables, scanCollection, scanEnvironment, scanVariables } from "../lib/secrets";
import { collectionDocsHtml } from "../lib/docsExport";
import { MockServerModal } from "./MockServer";
import { PerfTestModal } from "./PerfTest";
import { useVarIndex } from "./useVarIndex";
import type { EditorView } from "@codemirror/view";
import {
  Button,
  EmptyState,
  IconButton,
  KeyValueEditor,
  MenuButton,
  Panel,
  Segmented,
  Spinner,
  cx,
  type MenuItem,
  type SegOption,
  useEscapeKey,
} from "./ui";

// --- Drag and drop in the tree ------------------------------------------------
// The item being dragged (module state: dataTransfer can't be read on dragover).
let dragging: { colId: string; itemId: string } | null = null;

function findTreeItem(items: CollectionItem[], id: string): CollectionItem | undefined {
  for (const it of items) {
    if (it.id === id) return it;
    const hit = it.children?.length ? findTreeItem(it.children, id) : undefined;
    if (hit) return hit;
  }
  return undefined;
}

/** Can the dragged item land on `targetId`? Not on itself or inside itself. */
function dropAllowed(targetId: string | null): boolean {
  if (!dragging || dragging.itemId === targetId) return false;
  if (!targetId) return true;
  const col = useStore.getState().collections.find((c) => c.id === dragging!.colId);
  const item = col ? findTreeItem(col.items, dragging.itemId) : undefined;
  return !(item?.children?.length && findTreeItem(item.children, targetId));
}

/** Expanded collections/folders, remembered while the app runs (the panel
 *  unmounts when you switch sidebar tabs). */
const expandedIds = new Set<string>();
function useExpanded(id: string): [boolean, (v: boolean | ((o: boolean) => boolean)) => void] {
  const [open, setOpenState] = useState(() => expandedIds.has(id));
  const setOpen = (v: boolean | ((o: boolean) => boolean)) =>
    setOpenState((o) => {
      const next = typeof v === "function" ? v(o) : v;
      if (next) expandedIds.add(id);
      else expandedIds.delete(id);
      return next;
    });
  return [open, setOpen];
}

/** Ask where to save, write the file, and describe the outcome. */
async function exportToFile(
  defaultName: string,
  contents: string,
  note = "",
  filter: { name: string; extensions: string[] } = { name: "JSON", extensions: ["json"] },
): Promise<{ text: string; ok: boolean } | null> {
  const path = await saveDialog({ defaultPath: defaultName, filters: [filter] });
  if (!path) return null;
  try {
    await writeFile(path, contents);
    return { text: `Exported to ${path.split(/[\\/]/).pop()}.${note ? ` ${note}` : ""}`, ok: true };
  } catch (e) {
    return { text: `Export failed: ${e instanceof Error ? e.message : String(e)}`, ok: false };
  }
}

/** The note after an export that was secret-scanned. */
const secretNote = (redact: boolean, found: number) =>
  !found ? "" : redact ? `${found} secret${found === 1 ? " was" : "s were"} left out.` : `It includes ${found} secret${found === 1 ? "" : "s"}.`;

/** Settings a collection or folder can carry. */
interface ContainerSettings {
  auth: Auth;
  variables: KeyValue[];
  preRequestScript: string;
  postResponseScript: string;
  description: string;
  /** Collections only: environment selected when one of its requests opens. */
  pinnedEnvId: string;
}
type SettingsTab = "auth" | "variables" | "scripts" | "docs";

/** True when a collection/folder has anything set worth flagging in the tree. */
function hasSettings(x: { auth?: Auth; variables?: KeyValue[]; preRequestScript?: string; postResponseScript?: string }) {
  const authSet = !!x.auth && x.auth.kind !== "none" && x.auth.kind !== "inherit";
  return authSet || (x.variables?.length ?? 0) > 0 || !!x.preRequestScript?.trim() || !!x.postResponseScript?.trim();
}

/** Collection or folder settings: inherited auth, collection variables,
 *  scripts that run for every request inside, and markdown docs. */
function SettingsModal({
  kind,
  name,
  initial,
  initialTab = "auth",
  onSave,
  onClose,
}: {
  kind: "collection" | "folder";
  name: string;
  initial: Partial<ContainerSettings>;
  initialTab?: SettingsTab;
  onSave: (s: ContainerSettings) => Promise<void> | void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [scriptTab, setScriptTab] = useState<"pre" | "post">("pre");
  const scriptView = useRef<EditorView | null>(null);
  const varIndex = useVarIndex();
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<ContainerSettings>({
    auth: initial.auth ?? { ...defaultAuth(), kind: "inherit" },
    variables: initial.variables ?? [],
    preRequestScript: initial.preRequestScript ?? "",
    postResponseScript: initial.postResponseScript ?? "",
    description: initial.description ?? "",
    pinnedEnvId: initial.pinnedEnvId ?? "",
  });
  const envs = useStore((s) => s.envs);
  const set = (p: Partial<ContainerSettings>) => setDraft((d) => ({ ...d, ...p }));
  const where = kind === "collection" ? "this collection" : "this folder";
  const tabs: SegOption<SettingsTab>[] = [
    { value: "auth", label: "Auth", badge: draft.auth.kind !== "none" && draft.auth.kind !== "inherit" ? "•" : undefined },
    ...(kind === "collection"
      ? [{ value: "variables" as const, label: "Variables", badge: draft.variables.filter((v) => v.key).length || undefined }]
      : []),
    { value: "scripts", label: "Scripts", badge: draft.preRequestScript.trim() || draft.postResponseScript.trim() ? "•" : undefined },
    { value: "docs", label: "Docs", badge: draft.description.trim() ? "•" : undefined },
  ];

  const save = async () => {
    setBusy(true);
    try {
      await onSave(draft);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  useEscapeKey(onClose);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm"
      onClick={onClose}
    >
      <Panel className="flex max-h-[86vh] w-[40rem] max-w-[94vw] flex-col p-4 shadow-2xl">
        <div onClick={(e) => e.stopPropagation()} className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="text-sm font-semibold text-slate-800 dark:text-slate-100">
            {kind === "collection" ? "Collection" : "Folder"} settings — {name}
          </div>
          <Segmented options={tabs} value={tab} onChange={setTab} />
          <div className="min-h-0 flex-1 overflow-auto">
            {tab === "auth" && (
              <div className="space-y-2">
                <p className="text-[11px] text-slate-400">
                  Requests in {where} with auth set to <b>Inherit from parent</b> use this.
                </p>
                <AuthEditor value={draft.auth} onChange={(p) => set({ auth: { ...draft.auth, ...p } })} allowInherit />
              </div>
            )}
            {tab === "variables" && (
              <div className="space-y-2">
                <p className="text-[11px] text-slate-400">
                  Every request in {where} can use these as <code>{"{{name}}"}</code>. An environment value with the
                  same name wins; scripts read and change them with <code>pm.collectionVariables</code>.
                </p>
                <KeyValueEditor
                  items={draft.variables}
                  onChange={(variables) => set({ variables })}
                  keyPlaceholder="variable"
                  valuePlaceholder="value"
                  bulkEdit
                  secrets
                />
                <label className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2 text-xs text-slate-600 dark:border-white/[0.06] dark:text-slate-300">
                  <span className="font-medium">Pinned environment</span>
                  <select
                    value={draft.pinnedEnvId}
                    onChange={(e) => set({ pinnedEnvId: e.target.value })}
                    aria-label="Pinned environment"
                    className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs dark:border-white/10 dark:bg-[#141922]"
                  >
                    <option value="">None — keep whatever is selected</option>
                    {envs.map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.name}
                      </option>
                    ))}
                  </select>
                  <span className="basis-full text-[11px] text-slate-400">Opening a request from this collection switches to this environment.</span>
                </label>
              </div>
            )}
            {tab === "scripts" && (
              <div className="flex h-72 flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Segmented
                    options={[
                      { value: "pre", label: "Pre-request", badge: draft.preRequestScript.trim() ? "•" : undefined },
                      { value: "post", label: "Post-response", badge: draft.postResponseScript.trim() ? "•" : undefined },
                    ]}
                    value={scriptTab}
                    onChange={setScriptTab}
                  />
                  <SnippetMenu
                    phase={scriptTab}
                    onPick={(code) =>
                      insertSnippet(scriptView.current, code, (c) => {
                        const cur = scriptTab === "pre" ? draft.preRequestScript : draft.postResponseScript;
                        const next = (cur ? cur + "\n\n" : "") + c;
                        set(scriptTab === "pre" ? { preRequestScript: next } : { postResponseScript: next });
                      })
                    }
                  />
                </div>
                <span className="text-[11px] text-slate-400">
                  Runs for every request in {where}, before the request's own script.
                </span>
                <Panel className="min-h-0 flex-1 overflow-hidden">
                  <CodeEditor
                    key={scriptTab}
                    value={scriptTab === "pre" ? draft.preRequestScript : draft.postResponseScript}
                    onChange={(v) => set(scriptTab === "pre" ? { preRequestScript: v } : { postResponseScript: v })}
                    lang="javascript"
                    scriptApi
                    searchable
                    variables={varIndex}
                    onView={(v) => (scriptView.current = v)}
                    placeholder={
                      scriptTab === "pre"
                        ? "// e.g. refresh a token for every request\n// pm.collectionVariables.set('ts', Date.now());"
                        : "// e.g. a check every response must pass\n// pm.test('No server errors', () => pm.response.to.not.be.serverError);"
                    }
                  />
                </Panel>
              </div>
            )}
            {tab === "docs" && (
              <DocsEditor
                heightClass="h-72"
                value={draft.description}
                onChange={(description) => set({ description })}
                placeholder={`What ${where} covers, how to authenticate, test data to use…`}
              />
            )}
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" onClick={save} disabled={busy}>
              Save
            </Button>
          </div>
        </div>
      </Panel>
    </div>
  );
}

/** Which collection or folder row is being renamed (ids are unique across both). */
const RenameContext = createContext<{ renamingId: string | null; setRenamingId: (id: string | null) => void }>({
  renamingId: null,
  setRenamingId: () => {},
});

function itemMatches(item: CollectionItem, q: string): boolean {
  if (item.kind === "request") {
    return (
      item.name.toLowerCase().includes(q) ||
      (item.request?.url ?? "").toLowerCase().includes(q) ||
      (item.request?.method ?? "").toLowerCase().includes(q)
    );
  }
  return item.name.toLowerCase().includes(q) || filterItems(item.children ?? [], q).length > 0;
}

function filterItems(items: CollectionItem[], q: string): CollectionItem[] {
  if (!q) return items;
  const out: CollectionItem[] = [];
  for (const it of items) {
    if (it.kind === "request") {
      if (itemMatches(it, q)) out.push(it);
    } else {
      const kids = filterItems(it.children ?? [], q);
      if (kids.length) out.push({ ...it, children: kids });
      else if (it.name.toLowerCase().includes(q)) out.push(it); // folder name hit → keep subtree
    }
  }
  return out;
}

export function CollectionsPanel() {
  const collections = useStore((s) => s.collections);
  const upsertCollection = useStore((s) => s.upsertCollection);
  const query = useStore((s) => s.sidebarQuery).trim().toLowerCase();
  const [importOpen, setImportOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [exportNote, setExportNote] = useState<{ text: string; ok: boolean } | null>(null);
  const showNote = (res: { text: string; ok: boolean } | null) => {
    if (!res) return;
    setExportNote(res);
    setTimeout(() => setExportNote(null), 5000);
  };
  const { guard, element: guardElement } = useSecretGuard();
  const exportAll = () => {
    const st = useStore.getState();
    const day = new Date().toISOString().slice(0, 10);
    const findings = [
      ...st.collections.flatMap((c) => scanCollection(c).map((f) => ({ ...f, where: `${c.name} › ${f.where}` }))),
      ...st.envs.flatMap((e) => scanEnvironment(e)),
      ...scanVariables(st.globals, "Globals"),
    ];
    guard({
      what: "The backup",
      findings,
      exportWith: async (redact) =>
        showNote(
          await exportToFile(
            `Pulse backup ${day}.json`,
            redact
              ? backupToPostman(st.collections.map(redactCollection), st.envs.map(redactEnvironment), redactVariables(st.globals))
              : backupToPostman(st.collections, st.envs, st.globals),
            secretNote(redact, findings.length),
          ),
        ),
    });
  };
  const [error, setError] = useState<string | null>(null);

  const shown = query
    ? collections
        .map((c) => ({ ...c, items: filterItems(c.items, query) }))
        .filter((c) => c.items.length > 0 || c.name.toLowerCase().includes(query))
    : collections;

  const newCollection = async () => {
    setError(null);
    try {
      const saved = await upsertCollection({
        id: "",
        name: "New collection",
        items: [],
        createdAt: 0,
        updatedAt: 0,
      });
      // Drop straight into renaming the new collection: it sorts alphabetically
      // into a potentially long list, so without this it's easy to think the
      // button "did nothing." The row scrolls itself into view and focuses.
      if (saved?.id) setRenamingId(saved.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <RenameContext.Provider value={{ renamingId, setRenamingId }}>
    <div>
      <div className="flex items-center justify-between px-3 py-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
          Collections
        </span>
        <div className="flex items-center">
          <IconButton onClick={newCollection} title="New collection">
            <FolderPlus size={15} />
          </IconButton>
          <IconButton onClick={() => setImportOpen(true)} title="Import (Postman, Insomnia, HAR, OpenAPI, WSDL)" aria-label="Import">
            <Upload size={15} />
          </IconButton>
          <IconButton
            onClick={() => void exportAll()}
            title="Export everything (collections, environments, globals) as one backup file"
            aria-label="Export all"
          >
            <Download size={15} />
          </IconButton>
          <TrashButton />
        </div>
      </div>
      <UndoDeleteBar />
      {exportNote && (
        <div role="status" className={cx("px-3 pb-1 text-[11px]", exportNote.ok ? "text-emerald-500" : "text-rose-500")}>
          {exportNote.text}
        </div>
      )}

      {error && (
        <div className="mx-3 mb-1 rounded bg-rose-500/10 px-2 py-1 text-[11px] text-rose-500">
          Couldn’t create collection: {error}
        </div>
      )}

      {collections.length === 0 ? (
        <div className="px-3">
          <EmptyState
            icon={<Folder size={28} strokeWidth={1.3} />}
            title="No collections"
            subtitle="Create one, or import from Postman, Insomnia, a HAR file, an OpenAPI spec or a WSDL."
          >
            <Button variant="primary" onClick={() => setImportOpen(true)}>
              <Upload size={14} /> Import…
            </Button>
          </EmptyState>
        </div>
      ) : shown.length === 0 ? (
        <div className="px-3 py-6 text-center text-[11px] text-slate-400">
          No matches for “{query}”.
        </div>
      ) : (
        shown.map((c) => (
          <CollectionRow
            key={c.id}
            collection={c}
            forceOpen={!!query}
            isRenaming={c.id === renamingId}
            onStartRenaming={() => setRenamingId(c.id)}
            onStopRenaming={() => setRenamingId(null)}
            onNote={showNote}
          />
        ))
      )}

      {importOpen && <ImportModal onClose={() => setImportOpen(false)} />}
      {guardElement}
    </div>
    </RenameContext.Provider>
  );
}

function countRequests(items: CollectionItem[]): number {
  let n = 0;
  for (const it of items) n += it.kind === "request" ? 1 : countRequests(it.children ?? []);
  return n;
}

function CollectionRow({
  collection,
  forceOpen,
  isRenaming,
  onStartRenaming,
  onStopRenaming,
  onNote,
}: {
  collection: Collection;
  forceOpen?: boolean;
  isRenaming?: boolean;
  onStartRenaming?: () => void;
  onStopRenaming?: () => void;
  onNote?: (n: { text: string; ok: boolean } | null) => void;
}) {
  const { guard, element: guardElement } = useSecretGuard();
  const [open, setOpen] = useExpanded(collection.id);
  const isOpen = forceOpen || open;
  const [adding, setAdding] = useState(false);
  const [colDropOver, setColDropOver] = useState(false);
  const [mockOpen, setMockOpen] = useState(false);
  const [perfOpen, setPerfOpen] = useState(false);
  const moveItem = useStore((s) => s.moveCollectionItem);
  const removeCollection = useStore((s) => s.removeCollection);
  const addToCollection = useStore((s) => s.addToCollection);
  const runCollection = useStore((s) => s.runCollection);
  const upsertCollection = useStore((s) => s.upsertCollection);
  const updateCollection = useStore((s) => s.updateCollection);
  const duplicateCollection = useStore((s) => s.duplicateCollection);
  const addFolder = useStore((s) => s.addFolder);
  const { setRenamingId } = useContext(RenameContext);
  const rowRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(collection.name);
  const committing = useRef(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const configured = hasSettings(collection);

  const newFolder = async () => {
    const id = await addFolder(collection.id, null, "New folder");
    if (id) {
      setOpen(true);
      setRenamingId(id); // the new row opens in rename mode
    }
  };
  const menu: MenuItem[] = [
    { label: "Add current request", icon: <Plus size={13} />, onSelect: () => void add(), disabled: adding },
    { label: "New folder", icon: <FolderPlus size={13} />, onSelect: () => void newFolder() },
    { label: "Run collection", icon: <Play size={13} />, onSelect: () => void runCollection(collection.id) },
    { label: "Settings…", icon: <Settings2 size={13} />, onSelect: () => setSettingsOpen(true) },
    { label: "Rename", icon: <Pencil size={13} />, onSelect: () => onStartRenaming?.() },
    { label: "Duplicate", icon: <Copy size={13} />, onSelect: () => void duplicateCollection(collection.id) },
    { label: "Mock server…", icon: <Radio size={13} />, onSelect: () => setMockOpen(true) },
    { label: "Performance test…", icon: <Gauge size={13} />, onSelect: () => setPerfOpen(true) },
    {
      label: "Export (Postman v2.1)…",
      icon: <Download size={13} />,
      onSelect: () => {
        const findings = scanCollection(collection);
        guard({
          what: `“${collection.name}”`,
          findings,
          exportWith: async (redact) =>
            onNote?.(
              await exportToFile(
                `${fileStem(collection.name)}.postman_collection.json`,
                collectionToPostman(redact ? redactCollection(collection) : collection),
                secretNote(redact, findings.length),
              ),
            ),
        });
      },
    },
    {
      label: "Export docs (HTML)…",
      icon: <BookOpen size={13} />,
      onSelect: async () =>
        onNote?.(
          await exportToFile(`${fileStem(collection.name)} docs.html`, collectionDocsHtml(collection), "Credentials were left out.", {
            name: "HTML",
            extensions: ["html"],
          }),
        ),
    },
    {
      label: "Delete collection",
      icon: <Trash2 size={13} />,
      danger: true,
      confirmLabel: "Click again to delete",
      onSelect: () => void removeCollection(collection.id),
    },
  ];

  // When this row enters rename mode (right after creation, or on double-click),
  // scroll it into view and focus+select the name field so the collection is
  // unmistakably present and ready to name.
  useEffect(() => {
    if (!isRenaming) return;
    setDraft(collection.name);
    rowRef.current?.scrollIntoView({ block: "nearest" });
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [isRenaming, collection.name]);

  const commitRename = async () => {
    if (committing.current) return; // Enter + blur can both fire
    committing.current = true;
    try {
      const name = draft.trim();
      if (name && name !== collection.name) {
        await upsertCollection({ ...collection, name });
      }
      onStopRenaming?.();
    } finally {
      committing.current = false;
    }
  };

  // Guard against a double-click lost update (serialize read-modify-write).
  const add = async () => {
    setAdding(true);
    try {
      await addToCollection(collection.id, `${useStore.getState().request.method} request`);
      setOpen(true);
    } finally {
      setAdding(false);
    }
  };

  return (
    <div ref={rowRef} className="border-b border-slate-100 dark:border-white/[0.04]">
      <div
        className={cx("group flex items-center", colDropOver && "bg-indigo-500/10 ring-1 ring-inset ring-indigo-400")}
        onDragOver={(e) => {
          if (!dropAllowed(null)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (!colDropOver) setColDropOver(true);
        }}
        onDragLeave={() => setColDropOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setColDropOver(false);
          const d = dragging;
          dragging = null;
          if (!d) return;
          void moveItem(d.colId, d.itemId, collection.id, null, null).then((ok) => ok && setOpen(true));
        }}
      >
        {isRenaming ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-2">
            <Folder size={14} className="shrink-0 text-indigo-400" />
            <input
              ref={inputRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitRename();
                else if (e.key === "Escape") onStopRenaming?.();
              }}
              onBlur={commitRename}
              className="min-w-0 flex-1 rounded border border-indigo-400 bg-transparent px-1 py-0.5 text-xs font-semibold text-slate-700 outline-none dark:text-slate-200"
            />
          </div>
        ) : (
          <button
            onClick={() => setOpen((o) => !o)}
            onDoubleClick={onStartRenaming}
            title="Double-click to rename"
            className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-2 text-left transition hover:bg-slate-100 dark:hover:bg-white/[0.03]"
          >
            {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <Folder size={14} className="shrink-0 text-indigo-400" />
            <span className="truncate text-xs font-semibold text-slate-700 dark:text-slate-200">
              {collection.name}
            </span>
            <span className="ml-1 shrink-0 text-[10px] text-slate-400">
              {countRequests(collection.items)}
            </span>
          </button>
        )}
        {!isRenaming && (
          <>
            <IconButton
              onClick={() => runCollection(collection.id)}
              title="Run collection…"
              className="opacity-0 group-hover:opacity-100"
            >
              <Play size={13} />
            </IconButton>
            <IconButton
              onClick={() => setSettingsOpen(true)}
              title={configured ? "Collection settings (auth, variables, scripts or docs set)" : "Collection settings"}
              className={cx(configured ? "opacity-100" : "opacity-0 group-hover:opacity-100")}
            >
              <Settings2 size={13} className={configured ? "text-indigo-400" : undefined} />
            </IconButton>
            <MenuButton items={menu} title="Collection actions" className="mr-1 opacity-0 group-hover:opacity-100" />
          </>
        )}
      </div>
      {guardElement}
      {mockOpen && <MockServerModal collectionId={collection.id} onClose={() => setMockOpen(false)} />}
      {perfOpen && <PerfTestModal collectionId={collection.id} onClose={() => setPerfOpen(false)} />}
      {settingsOpen && (
        <SettingsModal
          kind="collection"
          name={collection.name}
          initial={collection}
          onSave={(s) => updateCollection(collection.id, s)}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {isOpen && (
        <div className="pb-1">
          {collection.items.length === 0 ? (
            <div className="px-8 py-1.5 text-[11px] text-slate-400">Empty</div>
          ) : (
            collection.items.map((it) => (
              <ItemRow
                key={it.id}
                item={it}
                parentId={null}
                depth={1}
                forceOpen={forceOpen}
                collectionId={collection.id}
                collectionName={collection.name}
              />
            ))
          )}
        </div>
      )}
    </div>
  );
}

function ItemRow({
  item,
  depth,
  forceOpen,
  collectionId,
  collectionName,
  parentId,
}: {
  item: CollectionItem;
  depth: number;
  forceOpen?: boolean;
  collectionId: string;
  collectionName: string;
  /** The folder this row sits in (null at the top level). */
  parentId: string | null;
}) {
  const [open, setOpen] = useExpanded(item.id);
  const moveItem = useStore((s) => s.moveCollectionItem);
  const [dropOver, setDropOver] = useState(false);
  const isOpen = forceOpen || open;
  const loadCollectionRequest = useStore((s) => s.loadCollectionRequest);
  const renameItem = useStore((s) => s.renameCollectionItem);
  const duplicateItem = useStore((s) => s.duplicateCollectionItem);
  const deleteItem = useStore((s) => s.deleteCollectionItem);
  const updateItem = useStore((s) => s.updateCollectionItem);
  const addFolder = useStore((s) => s.addFolder);
  const saveToCollection = useStore((s) => s.saveToCollection);
  const runCollection = useStore((s) => s.runCollection);
  const { renamingId, setRenamingId } = useContext(RenameContext);
  const pad = { paddingLeft: `${depth * 14 + 12}px` };

  const isFolder = item.kind === "folder";
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(item.name);
  const inputRef = useRef<HTMLInputElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const committing = useRef(false);
  const configured = isFolder && hasSettings(item);

  // A folder just created elsewhere asks to open in rename mode.
  useEffect(() => {
    if (renamingId === item.id) {
      setRenaming(true);
      setRenamingId(null);
    }
  }, [renamingId, item.id, setRenamingId]);
  useEffect(() => {
    if (!renaming) return;
    setDraft(item.name);
    const raf = requestAnimationFrame(() => {
      inputRef.current?.scrollIntoView({ block: "nearest" });
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [renaming, item.name]);

  const commitRename = async () => {
    if (committing.current) return; // Enter + blur can both fire
    committing.current = true;
    try {
      const name = draft.trim();
      if (name && name !== item.name) await renameItem(collectionId, item.id, name);
      setRenaming(false);
    } finally {
      committing.current = false;
    }
  };

  const newSubfolder = async () => {
    const id = await addFolder(collectionId, item.id, "New folder");
    if (id) {
      setOpen(true);
      setRenamingId(id);
    }
  };
  const addCurrentRequest = async () => {
    const s = useStore.getState();
    await saveToCollection(collectionId, item.id, s.requestName.trim() || `${s.request.method} request`);
    setOpen(true);
  };

  const menu: MenuItem[] = [
    ...(isFolder
      ? [
          { label: "Add current request here", icon: <Plus size={13} />, onSelect: () => void addCurrentRequest() },
          { label: "Run folder", icon: <Play size={13} />, onSelect: () => void runCollection(collectionId, item.id) },
          { label: "New folder", icon: <FolderPlus size={13} />, onSelect: () => void newSubfolder() },
          { label: "Settings…", icon: <Settings2 size={13} />, onSelect: () => setSettingsOpen(true) },
        ]
      : []),
    { label: "Rename", icon: <Pencil size={13} />, onSelect: () => setRenaming(true) },
    { label: "Duplicate", icon: <Copy size={13} />, onSelect: () => void duplicateItem(collectionId, item.id) },
    {
      label: isFolder ? "Delete folder" : "Delete request",
      icon: <Trash2 size={13} />,
      danger: true,
      confirmLabel: isFolder ? "Click again — deletes everything inside" : "Click again to delete",
      onSelect: () => void deleteItem(collectionId, item.id),
    },
  ];

  // Drag to reorder: drop on a folder to move inside it, on a request to
  // place before it.
  const dnd = {
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      dragging = { colId: collectionId, itemId: item.id };
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", item.name);
      e.stopPropagation();
    },
    onDragEnd: () => {
      dragging = null;
      setDropOver(false);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!dropAllowed(item.id)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      if (!dropOver) setDropOver(true);
    },
    onDragLeave: () => setDropOver(false),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDropOver(false);
      const d = dragging;
      dragging = null;
      if (!d) return;
      void moveItem(d.colId, d.itemId, collectionId, isFolder ? item.id : parentId, isFolder ? null : item.id).then((ok) => {
        if (ok && isFolder) setOpen(true);
      });
    },
  };
  const dropClass = dropOver
    ? isFolder
      ? "bg-indigo-500/10 ring-1 ring-inset ring-indigo-400"
      : "shadow-[inset_0_2px_0_0_rgb(99,102,241)]"
    : "";

  const RowActions = (
    <>
      {isFolder && (
        <IconButton
          onClick={() => setSettingsOpen(true)}
          title={configured ? "Folder settings (auth, scripts or docs set)" : "Folder settings"}
          className={cx(configured ? "opacity-100" : "opacity-0 group-hover:opacity-100")}
        >
          <Settings2 size={12} className={configured ? "text-indigo-400" : undefined} />
        </IconButton>
      )}
      <MenuButton
        items={menu}
        title={isFolder ? "Folder actions" : "Request actions"}
        className="mr-1 opacity-0 group-hover:opacity-100"
      />
    </>
  );

  // Inline rename field (shared by folders and requests).
  if (renaming) {
    return (
      <div style={pad} className="flex items-center gap-1.5 py-1 pr-2">
        {isFolder ? (
          <Folder size={13} className="shrink-0 text-slate-400" />
        ) : (
          <span className={cx("w-9 shrink-0 font-mono text-[10px] font-bold", methodColor(requestTag(item.request)))}>
            {requestTag(item.request)}
          </span>
        )}
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitRename();
            else if (e.key === "Escape") setRenaming(false);
          }}
          onBlur={commitRename}
          className="min-w-0 flex-1 rounded border border-indigo-400 bg-transparent px-1 py-0.5 text-xs text-slate-700 outline-none dark:text-slate-200"
        />
      </div>
    );
  }

  if (isFolder) {
    return (
      <div>
        <div className={cx("group flex items-center", dropClass)} {...dnd}>
          <button
            onClick={() => setOpen((o) => !o)}
            onDoubleClick={() => setRenaming(true)}
            style={pad}
            className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pr-2 text-left transition hover:bg-slate-100 dark:hover:bg-white/[0.03]"
            title="Double-click to rename"
          >
            {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Folder size={13} className="shrink-0 text-slate-400" />
            <span className="truncate text-xs text-slate-600 dark:text-slate-300">{item.name}</span>
            <span className="ml-1 text-[10px] text-slate-400">{countRequests(item.children ?? [])}</span>
          </button>
          {RowActions}
        </div>
        {settingsOpen && (
          <SettingsModal
            kind="folder"
            name={item.name}
            initial={item}
            onSave={(s) =>
              updateItem(collectionId, item.id, {
                auth: s.auth,
                description: s.description,
                preRequestScript: s.preRequestScript,
                postResponseScript: s.postResponseScript,
              })
            }
            onClose={() => setSettingsOpen(false)}
          />
        )}
        {isOpen &&
          (item.children ?? []).map((child) => (
            <ItemRow
              key={child.id}
              item={child}
              parentId={item.id}
              depth={depth + 1}
              forceOpen={forceOpen}
              collectionId={collectionId}
              collectionName={collectionName}
            />
          ))}
      </div>
    );
  }

  const exampleCount = item.examples?.length ?? 0;
  return (
    <div>
      <div className={cx("group flex items-center", dropClass)} {...dnd}>
        <button
          onClick={() =>
            item.request &&
            loadCollectionRequest(
              { collectionId, itemId: item.id, itemName: item.name, collectionName },
              item.request,
            )
          }
          onDoubleClick={() => setRenaming(true)}
          style={pad}
          className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pr-2 text-left transition hover:bg-slate-100 dark:hover:bg-white/[0.03]"
          title={item.request?.url}
        >
          <span className={cx("w-9 shrink-0 font-mono text-[10px] font-bold", methodColor(requestTag(item.request)))}>
            {requestTag(item.request)}
          </span>
          <span className="truncate text-xs text-slate-600 dark:text-slate-300">{item.name}</span>
        </button>
        {exampleCount > 0 && (
          <button
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            title={`${exampleCount} saved example${exampleCount === 1 ? "" : "s"}`}
            className="no-drag mr-0.5 flex shrink-0 items-center gap-0.5 rounded px-1 text-[10px] text-slate-400 transition hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-white/[0.05]"
          >
            {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            {exampleCount}
          </button>
        )}
        {RowActions}
      </div>
      {open && exampleCount > 0 && <ExampleList collectionId={collectionId} item={item} depth={depth + 1} />}
    </div>
  );
}

export function ImportModal({ onClose }: { onClose: () => void }) {
  const importPostman = useStore((s) => s.importPostman);
  const importOpenApi = useStore((s) => s.importOpenApi);
  const importWsdl = useStore((s) => s.importWsdl);
  const [source, setSource] = useState<"postman" | "openapi" | "wsdl">("postman");
  const [text, setText] = useState("");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const runPostman = async (texts: string[]) => {
    setBusy(true);
    setErr(null);
    try {
      setSummary(await importPostman(texts));
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const runOpenApi = async (texts: string[], hint?: string) => {
    setBusy(true);
    setErr(null);
    try {
      setSummary(await (source === "wsdl" ? importWsdl : importOpenApi)(texts, hint));
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const chooseFiles = async () => {
    try {
      const filters =
        source === "postman"
          ? [{ name: "Postman, Insomnia or HAR", extensions: ["json", "har"] }]
          : source === "wsdl"
            ? [{ name: "WSDL", extensions: ["wsdl", "xml"] }]
            : [{ name: "OpenAPI / Swagger", extensions: ["json", "yaml", "yml"] }];
      const sel = await open({ multiple: true, filters });
      if (!sel) return;
      const paths = Array.isArray(sel) ? sel : [sel];
      const texts: string[] = [];
      for (const p of paths) texts.push(await readTextFile(p));
      if (source === "postman") await runPostman(texts);
      else await runOpenApi(texts);
    } catch (e) {
      setErr(String(e));
    }
  };

  const fetchSpec = async () => {
    setBusy(true);
    setErr(null);
    try {
      const spec = await fetchText(url.trim());
      setSummary(await (source === "wsdl" ? importWsdl : importOpenApi)([spec], url.trim()));
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const isPostman = source === "postman";

  useEscapeKey(onClose);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm"
      onClick={onClose}
    >
      <Panel className="w-[34rem] max-w-[90vw] p-4 shadow-2xl">
        <div onClick={(e) => e.stopPropagation()} className="space-y-3">
          <div className="text-sm font-semibold text-slate-800 dark:text-slate-100">
            Import a collection
          </div>

          {summary ? (
            <div className="space-y-3">
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-600 dark:text-emerald-400">
                Imported <b>{summary.collections}</b> collection(s), <b>{summary.requests}</b>{" "}
                request(s)
                {summary.environments > 0 && (
                  <>
                    {", "}
                    <b>{summary.environments}</b> environment(s)
                  </>
                )}
                {(summary.globals ?? 0) > 0 && (
                  <>
                    {" "}
                    and <b>{summary.globals}</b> global variable(s)
                  </>
                )}
                .
              </div>
              <div className="flex justify-end">
                <Button variant="primary" onClick={onClose}>
                  Done
                </Button>
              </div>
            </div>
          ) : (
            <>
              <Segmented
                options={[
                  { value: "postman", label: "Postman / Insomnia / HAR" },
                  { value: "openapi", label: "OpenAPI / Swagger" },
                  { value: "wsdl", label: "WSDL" },
                ]}
                value={source}
                onChange={(s) => {
                  setSource(s);
                  setErr(null);
                }}
              />

              {!isPostman && (
                <div className="flex gap-2">
                  <input
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      setErr(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && url.trim()) fetchSpec();
                    }}
                    placeholder={source === "wsdl" ? "https://example.com/service?wsdl" : "https://api.example.com/openapi.json"}
                    spellCheck={false}
                    className="no-drag min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-800 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100"
                  />
                  <Button variant="primary" onClick={fetchSpec} disabled={busy || !url.trim()}>
                    {busy ? <Spinner className="h-4 w-4" /> : "Fetch"}
                  </Button>
                </div>
              )}

              <p className="text-xs text-slate-500 dark:text-slate-400">
                {isPostman
                  ? "Pick exported files — Postman collections, environments, globals or a full backup (v2.0/v2.1), Insomnia v4 exports, or a HAR from your browser's network tab. You can pick several."
                  : source === "wsdl"
                    ? "Load a WSDL 1.1 document — by URL above, a file, or pasted below. Every SOAP operation becomes a request with its envelope and SOAPAction."
                    : "Load an OpenAPI 3.x or Swagger 2.0 spec (JSON or YAML) — by URL above, a file, or pasted below."}
              </p>
              <Button variant="subtle" onClick={chooseFiles} disabled={busy} className="w-full">
                {busy ? <Spinner className="h-4 w-4" /> : <Upload size={15} />} Choose file(s)…
              </Button>

              <div className="flex items-center gap-2 text-[11px] text-slate-400">
                <div className="h-px flex-1 bg-slate-200 dark:bg-white/[0.08]" />
                or paste {isPostman ? "JSON" : source === "wsdl" ? "XML" : "JSON / YAML"}
                <div className="h-px flex-1 bg-slate-200 dark:bg-white/[0.08]" />
              </div>

              <textarea
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setErr(null);
                }}
                placeholder={
                  isPostman
                    ? '{ "info": { "name": "My API" }, "item": [ … ] }'
                    : source === "wsdl"
                      ? '<definitions xmlns="http://schemas.xmlsoap.org/wsdl/" …>'
                      : 'openapi: "3.0.0"\ninfo:\n  title: My API\npaths: …'
                }
                className="no-drag h-32 w-full resize-none rounded-lg border border-slate-200 bg-white p-2 font-mono text-xs text-slate-800 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100"
                spellCheck={false}
              />
              {err && <div className="text-xs text-rose-500">{err}</div>}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={onClose}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  onClick={() => (isPostman ? runPostman([text]) : runOpenApi([text]))}
                  disabled={busy || !text.trim()}
                >
                  Import {isPostman ? "JSON" : "spec"}
                </Button>
              </div>
            </>
          )}
        </div>
      </Panel>
    </div>
  );
}
