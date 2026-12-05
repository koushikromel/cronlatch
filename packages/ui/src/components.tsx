// SPDX-License-Identifier: AGPL-3.0-or-later
import { Component } from "preact";
import type { ComponentChildren, JSX } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { ApiError } from "./api";
import { STATUS_LABEL } from "./format";
import { Ctx, useApp } from "./state";
import type { Status } from "./types";

export const SELF_HOSTING_DOCS = "https://github.com/koushikromel/cronlatch/blob/main/docs/self-hosting.md";

export function StatusPill({ status, title }: { status: Status; title?: string }) {
  return <span class={`pill pill-${status}`} title={title}><span class="dot" aria-hidden="true" />{STATUS_LABEL[status]}</span>;
}

export function Button({ variant = "default", busy, children, ...rest }: JSX.IntrinsicElements["button"] & { variant?: "default" | "primary" | "danger" | "ghost"; busy?: boolean; type?: "button" | "submit"; disabled?: boolean }) {
  return (
    <button type="button" {...rest} class={`btn btn-${variant} ${rest.class ?? ""}`} disabled={rest.disabled || busy} aria-busy={busy || undefined}>
      {busy ? <span class="spinner" aria-hidden="true" /> : null}{children}
    </button>
  );
}

export function Field({ label, hint, error, children, id }: { label: string; hint?: ComponentChildren; error?: string | undefined; children: ComponentChildren; id?: string }) {
  return (
    <div class={`field ${error ? "has-error" : ""}`}>
      <label for={id}>{label}</label>
      {children}
      {error ? <div class="field-error" role="alert">{error}</div> : hint ? <div class="hint">{hint}</div> : null}
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: Error | null; onRetry?: () => void }) {
  // Safe without <Ctx.Provider> — this box is also shown when /meta itself failed.
  const ctx = useContext(Ctx);
  if (!error) return null;
  const limit = error instanceof ApiError && error.code === "limit_exceeded";
  return (
    <div class="callout callout-danger" role="alert">
      <strong>{limit ? "Limit reached" : "Something went wrong"}</strong>
      <span>{error.message}</span>
      {limit && ctx?.meta.limitHelp ? <a class="btn btn-primary" href={ctx.meta.limitHelp.href} data-native>{ctx.meta.limitHelp.label}</a> : null}
      {onRetry ? <Button variant="ghost" onClick={onRetry}>Try again</Button> : null}
    </div>
  );
}

/** Full-page error used when the dashboard cannot boot (API, network, or a render crash). */
export function FatalScreen({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  const misconfigured = /not configured/i.test(error.message);
  const offline = error instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(error.message);
  const title = misconfigured ? "cronlatch is not configured" : offline ? "Can't reach the server" : "The dashboard failed to load";
  const message = error.message
    .replace(/\n?See https:\/\/github\.com\/koushikromel\/cronlatch\/blob\/main\/docs\/self-hosting\.md\s*$/i, "")
    .trim() || (offline ? "Check your connection and that the Worker is running, then try again." : "An unexpected error stopped the dashboard.");
  return (
    <main class="center" data-fatal>
      <div class="card fatal-card" role="alert">
        <p class="logo big"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2" /><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg><span>cronlatch</span></p>
        <h1>{title}</h1>
        <p>{message}</p>
        <p><a href={SELF_HOSTING_DOCS} target="_blank" rel="noopener">Self-hosting docs</a></p>
        {onRetry ? <Button variant="primary" onClick={onRetry}>Try again</Button> : null}
      </div>
    </main>
  );
}

export class ErrorBoundary extends Component<{ children: ComponentChildren; fallback: (error: Error, reset: () => void) => ComponentChildren }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static override getDerivedStateFromError(error: Error) { return { error }; }
  override render() {
    if (this.state.error) return this.props.fallback(this.state.error, () => this.setState({ error: null }));
    return this.props.children;
  }
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return <div class="loading" role="status"><span class="spinner" aria-hidden="true" />{label}</div>;
}

export function Empty({ title, children, action }: { title: string; children?: ComponentChildren; action?: ComponentChildren }) {
  return <div class="empty"><h3>{title}</h3>{children ? <p>{children}</p> : null}{action}</div>;
}

export function Card({ title, actions, children, class: cls }: { title?: ComponentChildren; actions?: ComponentChildren; children: ComponentChildren; class?: string }) {
  return (
    <section class={`card ${cls ?? ""}`}>
      {title || actions ? <header class="card-head">{title ? <h2>{title}</h2> : <span />}{actions ? <div class="row gap-s">{actions}</div> : null}</header> : null}
      {children}
    </section>
  );
}

export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    const ok = document.execCommand?.("copy") ?? false; ta.remove(); return ok;
  }
}

export function CopyField({ value, label, mono = true }: { value: string; label?: string; mono?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div class="copy-field">
      <input readOnly value={value} class={mono ? "mono" : ""} aria-label={label ?? "Value"} onFocus={(e) => (e.currentTarget as HTMLInputElement).select()} />
      <Button onClick={async () => { if (await copyText(value)) { setCopied(true); setTimeout(() => setCopied(false), 1500); } }}>{copied ? "Copied" : "Copy"}</Button>
    </div>
  );
}

export function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div class="code">
      <pre><code>{code}</code></pre>
      <button type="button" class="code-copy" onClick={async () => { if (await copyText(code)) { setCopied(true); setTimeout(() => setCopied(false), 1500); } }}>{copied ? "Copied" : "Copy"}</button>
    </div>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: [T, string][]; value: T; onChange(v: T): void }) {
  return (
    <div class="tabs" role="tablist">
      {tabs.map(([k, label]) => (
        <button type="button" role="tab" aria-selected={k === value} class={k === value ? "active" : ""} onClick={() => onChange(k)}>{label}</button>
      ))}
    </div>
  );
}

/** Modal dialog using <dialog>. */
export function Modal({ title, open, onClose, children, footer }: { title: string; open: boolean; onClose(): void; children: ComponentChildren; footer?: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal?.() ?? d.setAttribute("open", "");
    if (!open && d.open) d.close?.() ?? d.removeAttribute("open");
  }, [open]);
  return (
    <dialog ref={ref} class="modal" onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      {open ? (
        <>
          <header class="modal-head"><h2>{title}</h2><button type="button" class="icon-btn" aria-label="Close" onClick={onClose}>×</button></header>
          <div class="modal-body">{children}</div>
          {footer ? <footer class="modal-foot">{footer}</footer> : null}
        </>
      ) : null}
    </dialog>
  );
}

/** Confirm with a modal; returns a trigger and the element to render. */
export function useConfirm() {
  const [state, setState] = useState<{ title: string; body: ComponentChildren; action: string; danger: boolean; resolve(v: boolean): void } | null>(null);
  const ask = (title: string, body: ComponentChildren, action = "Confirm", danger = true) =>
    new Promise<boolean>((resolve) => setState({ title, body, action, danger, resolve }));
  const close = (v: boolean) => { state?.resolve(v); setState(null); };
  const el = (
    <Modal title={state?.title ?? ""} open={!!state} onClose={() => close(false)}
      footer={<><Button variant="ghost" onClick={() => close(false)}>Cancel</Button><Button variant={state?.danger ? "danger" : "primary"} onClick={() => close(true)}>{state?.action}</Button></>}>
      {state?.body}
    </Modal>
  );
  return { ask, el };
}

/** Editable list of header name/value pairs. */
export function KeyValueEditor({ value, onChange, keyPlaceholder = "Header", valuePlaceholder = "Value", secret, label }: { value: [string, string][]; onChange(v: [string, string][]): void; keyPlaceholder?: string; valuePlaceholder?: string; secret?: boolean; label: string }) {
  const set = (i: number, j: 0 | 1, v: string) => onChange(value.map((p, k) => (k === i ? ((j === 0 ? [v, p[1]] : [p[0], v]) as [string, string]) : p)));
  return (
    <div class="kv" role="group" aria-label={label}>
      {value.map(([k, v], i) => (
        <div class="kv-row">
          <input value={k} placeholder={keyPlaceholder} aria-label={`${label} ${i + 1} name`} onInput={(e) => set(i, 0, e.currentTarget.value)} />
          <input value={v} placeholder={valuePlaceholder} aria-label={`${label} ${i + 1} value`} type={(secret ? "password" : "text") as "text"} autoComplete="off" onInput={(e) => set(i, 1, e.currentTarget.value)} />
          <button type="button" class="icon-btn" aria-label={`Remove ${label} ${i + 1}`} onClick={() => onChange(value.filter((_, k) => k !== i))}>×</button>
        </div>
      ))}
      <Button variant="ghost" onClick={() => onChange([...value, ["", ""]])}>+ Add</Button>
    </div>
  );
}

export function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange(v: boolean): void; label: string; hint?: string }) {
  return (
    <label class="toggle">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.currentTarget.checked)} />
      <span class="toggle-ui" aria-hidden="true" />
      <span><span class="toggle-label">{label}</span>{hint ? <span class="hint block">{hint}</span> : null}</span>
    </label>
  );
}

export function PageHead({ title, subtitle, actions, back }: { title: ComponentChildren; subtitle?: ComponentChildren; actions?: ComponentChildren; back?: { href: string; label: string } }) {
  return (
    <div class="page-head">
      <div>
        {back ? <a class="back" href={back.href}>← {back.label}</a> : null}
        <h1>{title}</h1>
        {subtitle ? <p class="muted">{subtitle}</p> : null}
      </div>
      {actions ? <div class="row gap-s wrap">{actions}</div> : null}
    </div>
  );
}
