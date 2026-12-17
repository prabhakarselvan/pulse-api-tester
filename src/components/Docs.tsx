import { useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { renderMarkdown } from "../lib/markdown";
import { Segmented } from "./ui";

/** Rendered Markdown; links open in the system browser. */
export function MarkdownView({ source, className }: { source: string; className?: string }) {
  const html = useMemo(() => renderMarkdown(source), [source]);
  return (
    <div
      className={`pulse-md ${className ?? ""}`}
      // Safe: renderMarkdown escapes everything and only emits its own tags.
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(e) => {
        const a = (e.target as HTMLElement).closest("a[data-external]") as HTMLAnchorElement | null;
        if (!a) return;
        e.preventDefault();
        void openUrl(a.getAttribute("href") ?? "").catch(() => {});
      }}
    />
  );
}

/** Markdown docs with Write / Preview. Opens in Preview when there's content. */
export function DocsEditor({
  value,
  onChange,
  placeholder,
  heightClass = "h-full",
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  heightClass?: string;
}) {
  const [mode, setMode] = useState<"write" | "preview">(value.trim() ? "preview" : "write");
  return (
    <div className={`flex min-h-0 flex-col gap-2 ${heightClass}`}>
      <div className="flex items-center justify-between gap-2">
        <Segmented
          options={[
            { value: "write", label: "Write" },
            { value: "preview", label: "Preview" },
          ]}
          value={mode}
          onChange={setMode}
        />
        <span className="text-[11px] text-slate-400">Markdown: # headings, **bold**, `code`, lists, tables, [links](https://…)</span>
      </div>
      {mode === "write" ? (
        <textarea
          autoFocus={!value}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          aria-label="Documentation"
          className="no-drag min-h-0 w-full flex-1 resize-none rounded-lg border border-slate-200 bg-white p-3 font-mono text-xs leading-relaxed text-slate-800 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100"
        />
      ) : value.trim() ? (
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-slate-200 p-4 dark:border-white/[0.07]">
          <MarkdownView source={value} />
        </div>
      ) : (
        <button
          onClick={() => setMode("write")}
          className="flex min-h-0 flex-1 items-center justify-center rounded-lg border border-dashed border-slate-300 text-xs text-slate-400 transition hover:border-indigo-400 hover:text-indigo-500 dark:border-white/10"
        >
          No documentation yet — click to write some.
        </button>
      )}
    </div>
  );
}
