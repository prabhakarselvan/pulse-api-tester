import { useEffect, useMemo, useRef } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { autocompletion, completeFromList, type CompletionSource } from "@codemirror/autocomplete";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { xml } from "@codemirror/lang-xml";
import { javascript, localCompletionSource, snippets } from "@codemirror/lang-javascript";
import type { Extension } from "@codemirror/state";
import { useStore } from "../store";
import type { BodyLang } from "../lib/format";
import type { VarIndex } from "../lib/varIndex";
import { refreshVars, varCompletionSource, variableExtensions } from "../lib/cmVars";
import { scriptCompletionSource } from "../lib/cmScript";

function langExtensions(lang: BodyLang): Extension[] {
  switch (lang) {
    case "json":
      return [json()];
    case "html":
      return [html()];
    case "xml":
      return [xml()];
    case "javascript":
      return [javascript()];
    default:
      return [];
  }
}

/** Completions a language registers through its language data. */
const languageCompletionSource: CompletionSource = (ctx) => {
  for (const src of ctx.state.languageDataAt<CompletionSource>("autocomplete", ctx.pos)) {
    if (typeof src !== "function") continue;
    const r = src(ctx);
    if (r) return r;
  }
  return null;
};

export function CodeEditor({
  value,
  onChange,
  lang = "text",
  readOnly = false,
  placeholder,
  wrap = true,
  searchable = false,
  onView,
  variables,
  scriptApi = false,
  onSelection,
  extraExtensions,
}: {
  value: string;
  onChange?: (v: string) => void;
  lang?: BodyLang;
  readOnly?: boolean;
  placeholder?: string;
  wrap?: boolean;
  /** Enable find-in-text (Cmd/Ctrl+F). Keeps the editor focusable when readOnly. */
  searchable?: boolean;
  /** Receive the underlying EditorView (e.g. to open the search panel). */
  onView?: (view: EditorView) => void;
  /** Colour, explain (hover) and complete `{{variables}}` using this index. */
  variables?: VarIndex;
  /** Autocomplete the `pm` script API (pre-request / post-response scripts). */
  scriptApi?: boolean;
  /** Called with the selected text and its screen position (null when cleared). */
  onSelection?: (sel: { text: string; before: string; left: number; top: number; bottom: number } | null) => void;
  /** More extensions (e.g. a language with its own completions, like GraphQL). Keep the array stable. */
  extraExtensions?: Extension[];
}) {
  const theme = useStore((s) => s.theme);
  // Extensions read the latest index through a ref, so a variable edit
  // recolours the text without rebuilding the editor.
  const varsRef = useRef(variables);
  varsRef.current = variables;
  const viewRef = useRef<EditorView | null>(null);
  const hasVars = !!variables;
  const selRef = useRef(onSelection);
  selRef.current = onSelection;
  const wantsSelection = !!onSelection;

  const extensions = useMemo(() => {
    const ext = langExtensions(lang);
    if (wrap) ext.push(EditorView.lineWrapping);
    if (searchable) {
      ext.push(search({ top: true }), highlightSelectionMatches(), keymap.of(searchKeymap));
    }
    const getIndex = () => varsRef.current;
    const sources: CompletionSource[] = [];
    if (hasVars) {
      ext.push(variableExtensions(getIndex));
      if (!readOnly) sources.push(varCompletionSource(getIndex));
    }
    if (scriptApi && !readOnly) {
      sources.push(scriptCompletionSource(getIndex), localCompletionSource, completeFromList(snippets));
    }
    if (extraExtensions?.length) {
      ext.push(...extraExtensions);
      // `override` hides a language's own completions, so ask it here too.
      if (!readOnly) sources.push(languageCompletionSource);
    }
    // One autocompletion() per editor: it owns every source.
    if (sources.length) ext.push(autocompletion({ override: sources, icons: true }));
    if (wantsSelection) {
      ext.push(
        EditorView.updateListener.of((u) => {
          if (!u.selectionSet) return;
          const r = u.state.selection.main;
          const text = r.empty ? "" : u.state.sliceDoc(r.from, r.to);
          if (!text.trim() || text.length > 4000) {
            selRef.current?.(null);
            return;
          }
          const line = u.state.doc.lineAt(r.from);
          const before = line.text.slice(0, r.from - line.from);
          // Measure after the update settles (coordsAtPos can't run mid-update).
          requestAnimationFrame(() => {
            const a = u.view.coordsAtPos(r.from);
            const b = u.view.coordsAtPos(r.to);
            if (!a || !b) return;
            selRef.current?.({
              text,
              before,
              left: Math.min(a.left, b.left),
              top: Math.min(a.top, b.top),
              bottom: Math.max(a.bottom, b.bottom),
            });
          });
        }),
      );
    }
    return ext;
  }, [lang, wrap, searchable, hasVars, scriptApi, readOnly, wantsSelection, extraExtensions]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: refreshVars.of(null) });
  }, [variables]);

  return (
    <CodeMirror
      value={value}
      onChange={onChange}
      theme={theme}
      readOnly={readOnly}
      // A searchable read-only view must stay focusable so Cmd/Ctrl+F reaches it.
      editable={!readOnly || searchable}
      onCreateEditor={(view) => {
        viewRef.current = view;
        onView?.(view);
      }}
      placeholder={placeholder}
      extensions={extensions}
      height="100%"
      style={{ height: "100%" }}
      basicSetup={{
        lineNumbers: true,
        foldGutter: true,
        highlightActiveLine: !readOnly,
        highlightActiveLineGutter: !readOnly,
        autocompletion: false,
        bracketMatching: true,
      }}
      className="h-full"
    />
  );
}
