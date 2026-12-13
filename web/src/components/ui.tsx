// Small UI kit adapted from Social0 frontend/src/components/app (PageHeader, StatusPill, Tabs, Drawer).
import { createContext, useCallback, useContext, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, Copy, X } from "lucide-react";

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export const btn = {
  base: "inline-flex items-center justify-center gap-1.5 rounded-lg text-sm font-semibold transition-colors disabled:opacity-50 disabled:pointer-events-none",
  primary: "bg-text text-bg-elevated hover:opacity-90 px-3.5 py-2",
  accent: "bg-accent text-accent-foreground hover:bg-accent-hover px-3.5 py-2",
  outline: "border border-border bg-bg-elevated text-text hover:bg-bg-subtle px-3 py-1.5",
  ghost: "text-text-muted hover:bg-bg-muted hover:text-text px-2.5 py-1.5",
  danger: "border border-danger-border bg-danger-soft text-danger hover:opacity-80 px-3 py-1.5",
};
export const button = (v: keyof Omit<typeof btn, "base">) => cx(btn.base, btn[v]);

export const inputCls =
  "w-full rounded-lg border border-border bg-bg-elevated px-3 py-2 text-sm text-text placeholder:text-text-subtle";

export function PageHeader({ title, subtitle, actions, children }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <header className="mb-6">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0 flex-[1_1_8rem]">
          <h1 className="dash-page-title">{title}</h1>
          {subtitle ? <p className="dash-page-subtitle">{subtitle}</p> : null}
        </div>
        {actions ? <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {children ? <div className="mt-5">{children}</div> : null}
    </header>
  );
}

const TONE = {
  neutral: "bg-chip text-text-muted",
  ok: "bg-ok-soft text-ok",
  warn: "bg-warning-soft text-warning",
  danger: "bg-danger-soft text-danger",
  info: "bg-info-soft text-info",
} as const;
export type Tone = keyof typeof TONE;

export function StatusPill({ tone = "neutral", children, pulse }: { tone?: Tone; children: ReactNode; pulse?: boolean }) {
  return (
    <span className={cx("inline-flex h-5 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 text-xs font-medium leading-none", TONE[tone])}>
      {pulse ? <span aria-hidden className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" /> : null}
      {children}
    </span>
  );
}

export function Tabs<T extends string>({ items, value, onChange, label }: {
  items: { value: T; label: string }[]; value: T; onChange: (v: T) => void; label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onKey = (e: KeyboardEvent) => {
    const i = items.findIndex((x) => x.value === value);
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = items[(i + d + items.length) % items.length];
    onChange(next.value);
    ref.current?.querySelector<HTMLElement>(`[data-v="${next.value}"]`)?.focus();
  };
  return (
    <div ref={ref} role="tablist" aria-label={label} onKeyDown={onKey} className="flex max-w-full items-center gap-4 overflow-x-auto border-b border-border">
      {items.map((t) => (
        <button
          key={t.value} type="button" role="tab" data-v={t.value} aria-selected={t.value === value}
          tabIndex={t.value === value ? 0 : -1} onClick={() => onChange(t.value)}
          className={cx("-mb-px shrink-0 border-b-2 px-0.5 pb-2.5 pt-1 text-sm font-medium transition-colors",
            t.value === value ? "border-text text-text" : "border-transparent text-text-muted hover:text-text")}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

/** Right-side sheet on the native <dialog>: focus trap, Esc and scrim come from the platform. */
export function Drawer({ open, onClose, title, icon, children }: { open: boolean; onClose: () => void; title: string; icon?: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref} className="drawer" aria-label={title} onClose={onClose}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}
    >
      {open ? (
        <div className="flex h-full flex-col">
          <div className="flex shrink-0 items-center gap-3 border-b border-border px-5 py-4">
            {icon}
            <h2 className="min-w-0 flex-1 truncate text-base font-semibold tracking-tight">{title}</h2>
            <button type="button" aria-label="Close" onClick={onClose} className="inline-flex size-8 items-center justify-center rounded-lg text-text-muted hover:bg-bg-muted hover:text-text">
              <X className="size-4" aria-hidden />
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-4">{children}</div>
        </div>
      ) : null}
    </dialog>
  );
}

/* Toasts */
type ToastKind = "ok" | "error";
const ToastCtx = createContext<(msg: string, kind?: ToastKind) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [t, setT] = useState<{ msg: string; kind: ToastKind; n: number } | null>(null);
  const show = useCallback((msg: string, kind: ToastKind = "ok") => setT({ msg, kind, n: Date.now() }), []);
  useEffect(() => {
    if (!t) return;
    const id = setTimeout(() => setT(null), 6000);
    return () => clearTimeout(id);
  }, [t]);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      <div aria-live="polite" role="status" className="pointer-events-none fixed inset-x-0 bottom-4 z-[100] flex justify-center px-4">
        {t ? (
          <div className={cx("pointer-events-auto flex max-w-md items-start gap-2 rounded-xl border px-4 py-3 text-sm shadow-lg",
            t.kind === "ok" ? "border-ok-border bg-ok-soft text-ok" : "border-danger-border bg-danger-soft text-danger")}>
            <span className="min-w-0 break-words">{t.msg}</span>
            <button type="button" aria-label="Dismiss" onClick={() => setT(null)} className="shrink-0 opacity-70 hover:opacity-100"><X className="size-4" aria-hidden /></button>
          </div>
        ) : null}
      </div>
    </ToastCtx.Provider>
  );
}

export async function copyText(s: string) {
  try { await navigator.clipboard.writeText(s); return true; } catch { return false; }
}

export function CopyButton({ text, label = "Copy", className }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  const toast = useToast();
  return (
    <button
      type="button"
      onClick={async () => {
        if (await copyText(text)) { setDone(true); setTimeout(() => setDone(false), 1500); } else toast("Could not copy. Select the text and copy it manually.", "error");
      }}
      className={className ?? cx(btn.base, "shrink-0 bg-white/10 px-2.5 py-1 text-xs text-code-text hover:bg-white/20")}
    >
      {done ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      {done ? "Copied" : label}
    </button>
  );
}

/** Dark, copyable command block. */
export function CodeBlock({ text, label }: { text: string; label?: string }) {
  return (
    <div>
      {label ? <div className="mb-1 text-xs font-medium text-text-muted">{label}</div> : null}
      <div className="flex items-start gap-2 rounded-lg bg-code-bg p-2.5 pl-3 text-code-text">
        <pre tabIndex={0} className="min-w-0 flex-1 overflow-x-auto whitespace-pre font-mono text-[12.5px] leading-6">{text}</pre>
        <CopyButton text={text} />
      </div>
    </div>
  );
}

/** Light copy box for values like the callback URL. */
export function CopyField({ value }: { value: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border bg-bg-subtle py-1.5 pl-3 pr-1.5">
      <code tabIndex={0} className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs">{value}</code>
      <CopyButton text={value} className={cx(btn.base, btn.outline, "shrink-0 !px-2 !py-1 text-xs")} />
    </div>
  );
}

export function Spinner({ label = "Loading" }: { label?: string }) {
  return <div role="status" className="py-16 text-center text-sm text-text-muted">{label}…</div>;
}

export function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-danger-border bg-danger-soft px-4 py-3 text-sm text-danger">
      <span className="min-w-0 flex-1">{message}</span>
      {onRetry ? <button type="button" onClick={onRetry} className={button("outline")}>Retry</button> : null}
    </div>
  );
}

export const card = "rounded-xl border border-border bg-bg-elevated";

export function Field({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5 text-[12.5px] font-semibold">
      {label}
      {children}
      {help ? <span className="text-xs font-normal text-text-muted">{help}</span> : null}
    </label>
  );
}
