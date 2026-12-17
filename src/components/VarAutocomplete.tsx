import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useVarIndex } from "./useVarIndex";
import { varCardDom } from "../lib/cmVars";
import { displayValue, rankSuggestions, SCOPE_LABEL } from "../lib/varIndex";

// Local to avoid an import cycle (ui.tsx uses this component).
const cx = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(" ");

const TOKEN_RE = /\{\{([^{}]+?)\}\}/g;

/** Split text into plain runs and `{{name}}` tokens. */
function segments(text: string): { text: string; name?: string }[] {
  const out: { text: string; name?: string }[] = [];
  let last = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    const i = m.index ?? 0;
    if (i > last) out.push({ text: text.slice(last, i) });
    out.push({ text: m[0], name: m[1] });
    last = i + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** A single-line text input with `{{variable}}` support: references are
 *  coloured by whether they resolve (a mirrored overlay draws the text), hover
 *  shows the value and where it comes from, and typing `{{` offers names.
 *  Enter or Tab (or click) completes to `{{name}}`. */
export function VarAutocomplete({
  value,
  onValueChange,
  suggestions,
  onEnter,
  className,
  placeholder,
  spellCheck,
  ariaLabel,
  onPasteText,
}: {
  value: string;
  onValueChange: (v: string) => void;
  suggestions: string[];
  onEnter?: () => void;
  className?: string;
  placeholder?: string;
  spellCheck?: boolean;
  ariaLabel?: string;
  /** Handle pasted text; return true when it was used (the paste is then cancelled). */
  onPasteText?: (text: string) => boolean;
}) {
  const index = useVarIndex();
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
      setRect({ left: r.left, top: r.bottom + 4, width: Math.max(r.width, 260) });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open, value]);

  // --- Highlight overlay ------------------------------------------------
  // Only when there is something to colour: the input's own text turns
  // transparent and an overlay with identical metrics draws it in colour.
  const highlight = value.includes("{{");
  const overlayRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLSpanElement>(null);
  const [overlayStyle, setOverlayStyle] = useState<CSSProperties | null>(null);
  const syncScroll = useCallback(() => {
    const el = ref.current;
    if (el && innerRef.current) innerRef.current.style.transform = `translateX(${-el.scrollLeft}px)`;
  }, []);
  useLayoutEffect(() => {
    if (!highlight) {
      setOverlayStyle(null);
      return;
    }
    const measure = () => {
      const el = ref.current;
      if (!el) return;
      const cs = getComputedStyle(el);
      const px = (v: string) => parseFloat(v) || 0;
      setOverlayStyle({
        left: el.offsetLeft,
        top: el.offsetTop,
        width: el.offsetWidth,
        height: el.offsetHeight,
        paddingLeft: px(cs.paddingLeft) + px(cs.borderLeftWidth),
        paddingRight: px(cs.paddingRight) + px(cs.borderRightWidth),
        paddingTop: px(cs.paddingTop) + px(cs.borderTopWidth),
        paddingBottom: px(cs.paddingBottom) + px(cs.borderBottomWidth),
        fontFamily: cs.fontFamily,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight as CSSProperties["fontWeight"],
        fontStyle: cs.fontStyle,
        letterSpacing: cs.letterSpacing,
        textTransform: cs.textTransform as CSSProperties["textTransform"],
        color: cs.color,
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (ref.current) ro.observe(ref.current);
    return () => ro.disconnect();
  }, [highlight, className]);
  useLayoutEffect(syncScroll, [value, overlayStyle, syncScroll]);

  // --- Hover card ---------------------------------------------------------
  const [hover, setHover] = useState<{ name: string; left: number; top: number; above: boolean } | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onMouseMove = (e: React.MouseEvent) => {
    if (!highlight || open || !overlayRef.current) return;
    const spans = overlayRef.current.querySelectorAll<HTMLSpanElement>("[data-var]");
    let found: { name: string; r: DOMRect } | null = null;
    for (const s of spans) {
      const r = s.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top - 2 && e.clientY <= r.bottom + 2) {
        found = { name: s.dataset.var!, r };
        break;
      }
    }
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    if (!found) {
      if (hover) hoverTimer.current = setTimeout(() => setHover(null), 120);
      return;
    }
    const { name, r } = found;
    if (hover?.name === name) return;
    hoverTimer.current = setTimeout(() => {
      const above = r.bottom + 140 > window.innerHeight;
      setHover({ name, left: Math.min(r.left, window.innerWidth - 360), top: above ? r.top - 8 : r.bottom + 6, above });
    }, 220);
  };
  const clearHover = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    setHover(null);
  };

  // Is the caret inside an unterminated `{{…` token? If so, offer matches.
  const compute = () => {
    const el = ref.current;
    if (!el || dismissed.current) return;
    // Read the live input: this also runs from a requestAnimationFrame
    // scheduled by an earlier render, whose `value` prop is already stale.
    const current = el.value;
    const caret = el.selectionStart ?? current.length;
    const before = current.slice(0, caret);
    const lastOpen = before.lastIndexOf("{{");
    const lastClose = before.lastIndexOf("}}");
    if (lastOpen >= 0 && lastOpen > lastClose) {
      const partial = before.slice(lastOpen + 2);
      if (!/[\s{}]/.test(partial)) {
        // Defined variables before dynamic ones; prefix matches first.
        const m = rankSuggestions(suggestions, partial, 10);
        if (m.length) {
          setMatches(m);
          setSel(0);
          tokenStart.current = lastOpen;
          setOpen(true);
          clearHover();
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
    const current = el.value;
    const caret = el.selectionStart ?? current.length;
    const start = tokenStart.current;
    // Don't double the closing braces when they're already there.
    const rest = current.slice(caret);
    const tail = rest.startsWith("}}") ? rest.slice(2) : rest;
    onValueChange(`${current.slice(0, start)}{{${name}}}${tail}`);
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
      syncScroll();
    });
  };

  const hint = (name: string) => {
    const info = index.get(name);
    if (!info) return null;
    if (info.kind === "dynamic") return info.description ?? "dynamic";
    return `${SCOPE_LABEL[info.kind]} · ${info.secret ? "secret" : displayValue(info, 40) || "(empty)"}`;
  };

  return (
    <div className="relative min-w-0 flex-1">
      <input
        ref={ref}
        value={value}
        onChange={(e) => {
          dismissed.current = false; // a real edit re-enables suggestions
          onValueChange(e.target.value);
          requestAnimationFrame(() => {
            compute();
            syncScroll();
          });
        }}
        onPaste={(e) => {
          if (onPasteText?.(e.clipboardData.getData("text"))) e.preventDefault();
        }}
        onClick={compute}
        onScroll={syncScroll}
        onSelect={syncScroll}
        onMouseMove={onMouseMove}
        onMouseLeave={clearHover}
        onKeyUp={(e) => {
          syncScroll();
          if (!["Enter", "ArrowUp", "ArrowDown", "Escape", "Tab"].includes(e.key)) compute();
        }}
        onBlur={() => {
          setTimeout(() => setOpen(false), 120);
          requestAnimationFrame(syncScroll);
        }}
        onKeyDown={(e) => {
          clearHover();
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
        style={highlight && overlayStyle ? { WebkitTextFillColor: "transparent" } : undefined}
        spellCheck={spellCheck}
        aria-label={ariaLabel}
        autoComplete="off"
      />
      {highlight && overlayStyle && (
        <div
          ref={overlayRef}
          aria-hidden
          style={{ ...overlayStyle, position: "absolute", display: "flex", alignItems: "center", overflow: "hidden", pointerEvents: "none", whiteSpace: "pre", boxSizing: "border-box" }}
        >
          <span ref={innerRef} style={{ display: "inline-block", willChange: "transform" }}>
            {segments(value).map((s, i) => {
              if (!s.name) return <span key={i}>{s.text}</span>;
              const info = index.get(s.name);
              const cls = info ? (info.kind === "dynamic" ? "pulse-var-dynamic" : "pulse-var-ok") : "pulse-var-missing";
              return (
                <span key={i} data-var={s.name} className={cls}>
                  {s.text}
                </span>
              );
            })}
          </span>
        </div>
      )}
      {hover &&
        createPortal(
          <div
            role="tooltip"
            style={{
              position: "fixed",
              left: Math.max(8, hover.left),
              top: hover.top,
              transform: hover.above ? "translateY(-100%)" : undefined,
              zIndex: 60,
              pointerEvents: "none",
            }}
            ref={(el) => {
              if (el) el.replaceChildren(varCardDom(hover.name, index));
            }}
          />,
          document.body,
        )}
      {open &&
        rect &&
        createPortal(
          <ul
            style={{ position: "fixed", left: rect.left, top: rect.top, width: rect.width }}
            className="z-50 max-h-64 overflow-auto rounded-lg border border-slate-200 bg-white py-1 shadow-xl dark:border-white/10 dark:bg-[#141922]"
          >
            {matches.map((m, i) => {
              const h = hint(m);
              return (
                <li key={m}>
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault(); // keep input focus; fire before blur
                      accept(m);
                    }}
                    onMouseEnter={() => setSel(i)}
                    className={cx(
                      "flex w-full items-center gap-3 px-3 py-1 text-left font-mono text-xs",
                      i === sel
                        ? "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300"
                        : "text-slate-600 dark:text-slate-300",
                    )}
                  >
                    <span className="shrink-0">
                      <span className="text-slate-400">{"{{"}</span>
                      {m}
                      <span className="text-slate-400">{"}}"}</span>
                    </span>
                    {h && <span className="ml-auto min-w-0 truncate font-sans text-[10px] text-slate-400">{h}</span>}
                  </button>
                </li>
              );
            })}
          </ul>,
          document.body,
        )}
    </div>
  );
}
