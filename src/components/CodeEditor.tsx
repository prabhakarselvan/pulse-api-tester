import { useMemo } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { xml } from "@codemirror/lang-xml";
import { javascript } from "@codemirror/lang-javascript";
import type { Extension } from "@codemirror/state";
import { useStore } from "../store";
import type { BodyLang } from "../lib/format";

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

export function CodeEditor({
  value,
  onChange,
  lang = "text",
  readOnly = false,
  placeholder,
  wrap = true,
  searchable = false,
  onView,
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
}) {
  const theme = useStore((s) => s.theme);
  const extensions = useMemo(() => {
    const ext = langExtensions(lang);
    if (wrap) ext.push(EditorView.lineWrapping);
    if (searchable) {
      ext.push(search({ top: true }), highlightSelectionMatches(), keymap.of(searchKeymap));
    }
    return ext;
  }, [lang, wrap, searchable]);

  return (
    <CodeMirror
      value={value}
      onChange={onChange}
      theme={theme}
      readOnly={readOnly}
      // A searchable read-only view must stay focusable so Cmd/Ctrl+F reaches it.
      editable={!readOnly || searchable}
      onCreateEditor={onView}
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
