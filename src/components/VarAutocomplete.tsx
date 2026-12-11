import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

// Local to avoid an import cycle (ui.tsx uses this component).
const cx = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(" ");

/** A single-line text input with `{{variable}}` autocomplete. When the caret is
 *  inside an open `{{…` token, a dropdown offers matching variable names; Enter
 *  or Tab (or click) completes it to `{{name}}`. Typing the full name always
 *  works too, so the feature only ever helps. */
export function VarAutocomplete({
  value,
  onValueChange,
  suggestions,
  onEnter,
  className,
  placeholder,
  spellCheck,
  ariaLabel,
}: {
  value: string;
  onValueChange: (v: string) => void;
  suggestions: string[];
  onEnter?: () => void;
  className?: string;
  placeholder?: string;
  spellCheck?: boolean;
  ariaLabel?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [matches, setMatches] = useState<string[]>([]);
  const [sel, setSel] = useState(0);
  const tokenStart = useRef(-1);
  // Set when the user dismisses with Escape; cleared on the next edit so the
  // dropdown stays closed until they actually type again.
  const dismissed = useRef(false);
  // The dropdown is portaled to <body> (position:fixed) so it's never clipped
  // by an ancestor's overflow:hidden (e.g. the key/value editor's rounded box).
  const [rect, setRect] = useState<{ left: number; top: number; width: number } | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const el = ref.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setRect({ left: r.left, top: r.bottom + 4, width: Math.max(r.width, 200) });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open, value]);

  // Is the caret inside an unterminated `{{…` token? If so, offer matches.
  const compute = () => {
    const el = ref.current;
    if (!el || dismissed.current) return;
    const caret = el.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const lastOpen = before.lastIndexOf("{{");
    const lastClose = before.lastIndexOf("}}");
    if (lastOpen >= 0 && lastOpen > lastClose) {
      const partial = before.slice(lastOpen + 2);
      if (!/[\s{}]/.test(partial)) {
        const p = partial.toLowerCase();
        const m = suggestions.filter((s) => s.toLowerCase().includes(p)).slice(0, 8);
        if (m.length) {
          setMatches(m);
          setSel(0);
          tokenStart.current = lastOpen;
          setOpen(true);
          return;
        }
      }
    }
    setOpen(false);
    tokenStart.current = -1;
  };

  const accept = (name: string) => {
    const el = ref.current;
    if (!el || tokenStart.current < 0) return;
    const caret = el.selectionStart ?? value.length;
    const start = tokenStart.current;
    onValueChange(`${value.slice(0, start)}{{${name}}}${value.slice(caret)}`);
    setOpen(false);
    tokenStart.current = -1;
    const pos = start + name.length + 4; // past the inserted `}}`
    requestAnimationFrame(() => {
      el.focus();
      try {
        el.setSelectionRange(pos, pos);
      } catch {
        /* ignore */
      }
    });
  };

  return (
    <div className="relative min-w-0 flex-1">
      <input
        ref={ref}
        value={value}
        onChange={(e) => {
          dismissed.current = false; // a real edit re-enables suggestions
          onValueChange(e.target.value);
          requestAnimationFrame(compute);
        }}
        onClick={compute}
        onKeyUp={(e) => {
          if (!["Enter", "ArrowUp", "ArrowDown", "Escape", "Tab"].includes(e.key)) compute();
        }}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={(e) => {
          if (open && matches.length) {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => (s + 1) % matches.length);
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => (s - 1 + matches.length) % matches.length);
              return;
            }
            if (e.key === "Enter" || e.key === "Tab") {
              e.preventDefault();
              accept(matches[sel]);
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              dismissed.current = true;
              setOpen(false);
              return;
            }
          }
          if (e.key === "Enter") onEnter?.();
        }}
        placeholder={placeholder}
        className={className}
        spellCheck={spellCheck}
        aria-label={ariaLabel}
        autoComplete="off"
      />
      {open &&
        rect &&
        createPortal(
          <ul
            style={{ position: "fixed", left: rect.left, top: rect.top, width: rect.width }}
            className="z-50 max-h-56 overflow-auto rounded-lg border border-slate-200 bg-white py-1 shadow-xl dark:border-white/10 dark:bg-[#141922]"
          >
            {matches.map((m, i) => (
            <li key={m}>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault(); // keep input focus; fire before blur
                  accept(m);
                }}
                onMouseEnter={() => setSel(i)}
                className={cx(
                  "flex w-full items-center px-3 py-1 text-left font-mono text-xs",
                  i === sel
                    ? "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300"
                    : "text-slate-600 dark:text-slate-300",
                )}
              >
                <span className="text-slate-400">{"{{"}</span>
                {m}
                <span className="text-slate-400">{"}}"}</span>
              </button>
            </li>
            ))}
          </ul>,
          document.body,
        )}
    </div>
  );
}
