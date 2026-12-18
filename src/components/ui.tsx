import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Eye, EyeOff, Lock, LockOpen, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import type { KeyValue } from "../lib/types";
import { emptyKV } from "../lib/samples";
import { VarAutocomplete } from "./VarAutocomplete";

export const cx = clsx;

/** Close on Escape, unless something inside already handled it. */
export function useEscapeKey(onClose: () => void, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, enabled]);
}

// --- Panel -----------------------------------------------------------------
export function Panel({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cx(
        "rounded-xl border border-slate-200 bg-white dark:border-white/[0.08] dark:bg-[#0f131c]",
        className,
      )}
    >
      {children}
    </div>
  );
}

// --- Button ----------------------------------------------------------------
type ButtonVariant = "primary" | "ghost" | "subtle" | "danger";

export function Button({
  variant = "subtle",
  className,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
}) {
  const styles: Record<ButtonVariant, string> = {
    primary:
      "bg-indigo-500 text-white hover:bg-indigo-600 active:bg-indigo-700 shadow-sm",
    ghost:
      "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-white/[0.06]",
    subtle:
      "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-200 dark:hover:bg-white/[0.07]",
    danger:
      "text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/10",
  };
  return (
    <button
      className={cx(
        "no-drag inline-flex select-none items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50",
        styles[variant],
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

export interface MenuItem {
  label: string;
  icon?: React.ReactNode;
  onSelect: () => void;
  /** Red text — for destructive actions. */
  danger?: boolean;
  /** If set, the first click arms the item (showing this label) and a second
   *  click runs it — a confirm step without a dialog. */
  confirmLabel?: string;
  disabled?: boolean;
}

/** A "⋯" button that opens a small action menu. The menu is portaled to <body>
 *  (fixed-positioned) so a scrolling sidebar can't clip it, flips upward near
 *  the bottom edge, and closes on outside click, Escape, scroll or resize. */
export function MenuButton({
  items,
  title = "More actions",
  className,
}: {
  items: MenuItem[];
  title?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [armed, setArmed] = useState<number | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const show = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const width = 208;
    const height = items.length * 30 + 10;
    const left = Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8));
    const below = r.bottom + 4;
    const top = below + height > window.innerHeight - 8 ? Math.max(8, r.top - height - 4) : below;
    setPos({ left, top });
    setArmed(null);
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const close = (e?: Event) => {
      if (e && menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        title={title}
        aria-label={title}
        aria-haspopup="menu"
        aria-expanded={open}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={() => (open ? setOpen(false) : show())}
        className={cx(
          "no-drag inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-white/[0.06] dark:hover:text-slate-200",
          open && "bg-slate-100 text-slate-700 opacity-100 dark:bg-white/[0.06] dark:text-slate-200",
          className,
        )}
      >
        <MoreHorizontal size={14} />
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{ position: "fixed", left: pos.left, top: pos.top, width: 208 }}
            className="z-50 rounded-lg border border-slate-200 bg-white py-1 shadow-xl dark:border-white/10 dark:bg-[#161a23]"
          >
            {items.map((it, i) => (
              <button
                key={it.label}
                type="button"
                role="menuitem"
                disabled={it.disabled}
                onClick={() => {
                  if (it.confirmLabel && armed !== i) {
                    setArmed(i);
                    return;
                  }
                  setOpen(false);
                  it.onSelect();
                }}
                className={cx(
                  "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition disabled:opacity-40",
                  it.danger
                    ? "text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/10"
                    : "text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-white/[0.06]",
                  armed === i && "bg-rose-50 font-semibold dark:bg-rose-500/10",
                )}
              >
                <span className="inline-flex w-4 shrink-0 justify-center">{it.icon}</span>
                {armed === i && it.confirmLabel ? it.confirmLabel : it.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}

// --- Overlays ----------------------------------------------------------------
// Modals and dropdowns render into <body>. An ancestor with a backdrop-filter
// (the title bar), transform or filter becomes the containing block for
// position:fixed descendants, which would otherwise trap an overlay inside it.

/** Render children directly into <body>. */
export function BodyPortal({ children }: { children: React.ReactNode }) {
  return createPortal(children, document.body);
}

/** A dropdown panel under `anchor` (right-aligned), in <body>, with a click-away backdrop. */
export function AnchoredPanel({
  anchor,
  onClose,
  className,
  children,
}: {
  anchor: HTMLElement | null;
  onClose: () => void;
  className?: string;
  children: React.ReactNode;
}) {
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      if (!anchor) return;
      const r = anchor.getBoundingClientRect();
      setPos({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);
  // Escape closes (an input inside may use Escape itself and stop it).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      {pos && (
        <div style={{ position: "fixed", top: pos.top, right: pos.right }} className={cx("z-50", className)}>
          {children}
        </div>
      )}
    </>,
    document.body,
  );
}

export function IconButton({
  className,
  children,
  ref,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { ref?: React.Ref<HTMLButtonElement> }) {
  return (
    <button
      ref={ref}
      className={cx(
        "no-drag inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-white/[0.06] dark:hover:text-slate-200",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

// --- Segmented control / tabs ---------------------------------------------
export interface SegOption<T extends string> {
  value: T;
  label: string;
  badge?: number | string;
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  className,
  compact = false,
}: {
  options: SegOption<T>[];
  value: T;
  onChange: (v: T) => void;
  className?: string;
  /** Tighter padding, for rows with many options. */
  compact?: boolean;
}) {
  return (
    <div
      className={cx(
        // Never wider than its row: scrolls sideways instead of overflowing.
        "no-drag inline-flex max-w-full overflow-x-auto rounded-lg bg-slate-100 p-0.5 dark:bg-white/[0.04]",
        className,
      )}
    >
      {options.map((o) => (
        <button
          key={o.value}
          onClick={() => onChange(o.value)}
          className={cx(
            "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md py-1 text-xs font-medium transition",
            compact ? "px-2" : "px-3",
            value === o.value
              ? "bg-white text-slate-900 shadow-sm dark:bg-white/10 dark:text-white"
              : "text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200",
          )}
        >
          {o.label}
          {o.badge != null && o.badge !== 0 && o.badge !== "" && (
            <span className="rounded-full bg-slate-200 px-1.5 text-[10px] font-semibold text-slate-600 dark:bg-white/10 dark:text-slate-300">
              {o.badge}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

// --- Inputs ----------------------------------------------------------------
export function TextInput({
  className,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cx(
        "no-drag w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/20 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100 dark:placeholder:text-slate-500",
        className,
      )}
      {...props}
    />
  );
}

export function Select({
  className,
  children,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cx(
        "no-drag cursor-pointer rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-slate-800 outline-none transition focus:border-indigo-400 dark:border-white/10 dark:bg-[#141925] dark:text-slate-100",
        className,
      )}
      {...props}
    >
      {children}
    </select>
  );
}

// --- Educational info tooltip ---------------------------------------------
export function InfoTip({ text }: { text: string }) {
  return (
    <span className="no-drag group relative inline-flex">
      <span
        tabIndex={0}
        className="inline-flex h-3.5 w-3.5 cursor-help items-center justify-center rounded-full border border-slate-300 text-[9px] font-bold leading-none text-slate-400 transition hover:border-indigo-400 hover:text-indigo-500 dark:border-white/20 dark:text-slate-500"
        aria-label={text}
      >
        ?
      </span>
      <span className="pointer-events-none absolute left-1/2 top-5 z-50 w-60 -translate-x-1/2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-[11px] font-normal leading-snug text-slate-600 opacity-0 shadow-xl transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 dark:border-white/10 dark:bg-[#1a1f2b] dark:text-slate-300">
        {text}
      </span>
    </span>
  );
}

// --- Spinner ---------------------------------------------------------------
export function Spinner({ className }: { className?: string }) {
  return (
    <span
      className={cx(
        "inline-block animate-spin rounded-full border-2 border-current border-t-transparent",
        className,
      )}
    />
  );
}

// --- Empty state -----------------------------------------------------------
export function EmptyState({
  icon,
  title,
  subtitle,
  children,
}: {
  icon?: React.ReactNode;
  title: string;
  subtitle?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center p-8 text-center">
      {icon && <div className="mb-3 text-slate-300 dark:text-slate-600">{icon}</div>}
      <div className="text-sm font-medium text-slate-700 dark:text-slate-200">
        {title}
      </div>
      {subtitle && (
        <div className="mt-1 max-w-xs text-xs text-slate-500 dark:text-slate-400">
          {subtitle}
        </div>
      )}
      {children && <div className="mt-4">{children}</div>}
    </div>
  );
}

// --- Key/Value editor ------------------------------------------------------
/** Serialize rows to Postman-style bulk text (`key:value`, `//` = disabled). */
function kvToText(items: KeyValue[]): string {
  return items.map((r) => `${r.enabled ? "" : "//"}${r.key}:${r.value}`).join("\n");
}
function kvFromText(text: string): KeyValue[] {
  const out: KeyValue[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const enabled = !t.startsWith("//");
    const body = enabled ? t : t.slice(2).trim();
    const idx = body.indexOf(":");
    const key = (idx === -1 ? body : body.slice(0, idx)).trim();
    const value = idx === -1 ? "" : body.slice(idx + 1).trim();
    out.push({ enabled, key, value });
  }
  return out;
}

export function KeyValueEditor({
  items,
  onChange,
  keyPlaceholder = "Key",
  valuePlaceholder = "Value",
  bulkEdit = false,
  varSuggestions,
  secrets = false,
  descriptions = false,
  toolbar,
}: {
  items: KeyValue[];
  onChange: (items: KeyValue[]) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  /** Offer a Postman-style "Bulk edit" toggle (paste key:value lines). */
  bulkEdit?: boolean;
  /** When set, value cells get `{{variable}}` autocomplete from these names. */
  varSuggestions?: string[];
  /** Variables: rows can be marked secret, which masks the value on screen. */
  secrets?: boolean;
  /** Offer a Description column (shown once any row has one, or on request). */
  descriptions?: boolean;
  /** Extra controls at the left of the editor's link row (e.g. presets). */
  toolbar?: React.ReactNode;
}) {
  const [bulk, setBulk] = useState(false);
  const [draft, setDraft] = useState("");
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const [showDesc, setShowDesc] = useState(false);
  const descVisible = descriptions && (showDesc || items.some((r) => r.description));

  const enterBulk = () => {
    setDraft(kvToText(items));
    setBulk(true);
  };

  if (bulkEdit && bulk) {
    return (
      <div className="space-y-1">
        <div className="flex justify-end">
          <button
            onClick={() => setBulk(false)}
            className="no-drag text-[11px] text-indigo-500 transition hover:underline"
          >
            Key-value edit
          </button>
        </div>
        <textarea
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            // Keep each row's secret flag and description across bulk edits.
            const prev = new Map(items.map((r) => [r.key, r]));
            onChange(
              kvFromText(e.target.value).map((r) => {
                const p = prev.get(r.key);
                return p ? { ...r, ...(p.secret ? { secret: true } : {}), ...(p.description ? { description: p.description } : {}) } : r;
              }),
            );
          }}
          spellCheck={false}
          placeholder={`${keyPlaceholder}:${valuePlaceholder}\n// disabled line`}
          className="no-drag h-40 w-full resize-y rounded-lg border border-slate-200 bg-white p-2 font-mono text-xs text-slate-800 outline-none placeholder:text-slate-400 focus:border-indigo-400 dark:border-white/[0.07] dark:bg-white/[0.02] dark:text-slate-100 dark:placeholder:text-slate-600"
        />
      </div>
    );
  }

  // Render all items plus a trailing blank row for quick entry.
  const rows = [...items, emptyKV()];

  const update = (index: number, partial: Partial<KeyValue>) => {
    // Editing the trailing blank row promotes it to a real row (a fresh blank
    // then appears). Existing rows are updated in place and never pruned
    // mid-edit, so row positions — and input focus — stay stable.
    if (index === items.length) {
      onChange([...items, { ...emptyKV(), ...partial }]);
    } else {
      onChange(items.map((r, i) => (i === index ? { ...r, ...partial } : r)));
    }
  };

  const remove = (index: number) => {
    onChange(items.filter((_, i) => i !== index));
  };

  return (
    <div className="space-y-1">
      {(bulkEdit || (descriptions && !descVisible) || toolbar) && (
        <div className="flex items-center justify-end gap-3">
          {toolbar && <div className="mr-auto flex items-center">{toolbar}</div>}
          {descriptions && !descVisible && (
            <button
              onClick={() => setShowDesc(true)}
              className="no-drag text-[11px] text-slate-400 transition hover:text-indigo-500 hover:underline"
            >
              Add descriptions
            </button>
          )}
          {bulkEdit && (
            <button
              onClick={enterBulk}
              className="no-drag text-[11px] text-indigo-500 transition hover:underline"
            >
              Bulk edit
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
              placeholder={keyPlaceholder}
              aria-label={keyPlaceholder}
              onChange={(e) => update(i, { key: e.target.value })}
              className="no-drag min-w-0 flex-1 bg-transparent px-1 py-1 font-mono text-xs text-slate-800 outline-none placeholder:text-slate-400 dark:text-slate-100 dark:placeholder:text-slate-600"
            />
            <span className="text-slate-300 dark:text-slate-700">:</span>
            {varSuggestions ? (
              <VarAutocomplete
                value={row.value}
                onValueChange={(value) => update(i, { value })}
                suggestions={varSuggestions}
                placeholder={valuePlaceholder}
                ariaLabel={valuePlaceholder}
                spellCheck={false}
                className="no-drag w-full bg-transparent px-1 py-1 font-mono text-xs text-slate-800 outline-none placeholder:text-slate-400 dark:text-slate-100 dark:placeholder:text-slate-600"
              />
            ) : (
              <input
                value={row.value}
                type={row.secret && !revealed.has(i) ? "password" : "text"}
                placeholder={valuePlaceholder}
                aria-label={valuePlaceholder}
                onChange={(e) => update(i, { value: e.target.value })}
                spellCheck={false}
                autoComplete="off"
                className="no-drag min-w-0 flex-1 bg-transparent px-1 py-1 font-mono text-xs text-slate-800 outline-none placeholder:text-slate-400 dark:text-slate-100 dark:placeholder:text-slate-600"
              />
            )}
            {descVisible && (
              <input
                value={row.description ?? ""}
                placeholder="Description"
                aria-label="Description"
                onChange={(e) => update(i, { description: e.target.value })}
                className="no-drag w-[28%] min-w-0 shrink-0 bg-transparent px-1 py-1 text-xs text-slate-500 outline-none placeholder:text-slate-400 dark:text-slate-400 dark:placeholder:text-slate-600"
              />
            )}
            {secrets && !isBlank && row.secret && (
              <IconButton
                onClick={() =>
                  setRevealed((r) => {
                    const n = new Set(r);
                    if (n.has(i)) n.delete(i);
                    else n.add(i);
                    return n;
                  })
                }
                title={revealed.has(i) ? "Hide value" : "Show value"}
                aria-label={revealed.has(i) ? "Hide value" : "Show value"}
              >
                {revealed.has(i) ? <EyeOff size={13} /> : <Eye size={13} />}
              </IconButton>
            )}
            {secrets && !isBlank && (
              <IconButton
                onClick={() => update(i, { secret: !row.secret })}
                title={row.secret ? "Secret — value is masked. Click to make it plain." : "Mark as secret (mask the value)"}
                aria-label={row.secret ? "Make plain" : "Mark as secret"}
                aria-pressed={!!row.secret}
              >
                {row.secret ? <Lock size={13} className="text-amber-500" /> : <LockOpen size={13} />}
              </IconButton>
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
