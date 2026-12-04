// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "preact/hooks";
import { api, ApiError } from "../api";
import { Button, Card, Empty, ErrorBox, Field, Loading, Modal, PageHead, Toggle, useConfirm } from "../components";
import { useApp, useAsync } from "../state";
import type { Channel, ChannelKind } from "../types";

const MASK = "••••••••";

interface KindInfo { label: string; fields: { key: string; label: string; secret?: boolean; placeholder?: string; hint?: string; list?: boolean }[]; help: preact.ComponentChildren }
export const KINDS: Record<ChannelKind, KindInfo> = {
  telegram: {
    label: "Telegram",
    fields: [
      { key: "botToken", label: "Bot token", secret: true, placeholder: "123456:ABC-DEF…" },
      { key: "chatId", label: "Chat ID", placeholder: "-1001234567890 or @channel" },
    ],
    help: <>Create a bot with <a href="https://t.me/BotFather" target="_blank" rel="noopener">@BotFather</a>, add it to your chat and send a message. Your chat ID is in <code>https://api.telegram.org/bot&lt;token&gt;/getUpdates</code>.</>,
  },
  slack: { label: "Slack", fields: [{ key: "webhookUrl", label: "Incoming webhook URL", secret: true, placeholder: "https://hooks.slack.com/services/…" }], help: <>In Slack, create an app with <em>Incoming Webhooks</em> enabled and copy the URL for your channel.</> },
  discord: { label: "Discord", fields: [{ key: "webhookUrl", label: "Webhook URL", secret: true, placeholder: "https://discord.com/api/webhooks/…" }], help: <>Channel settings → Integrations → Webhooks → New Webhook → Copy URL.</> },
  webhook: {
    label: "Webhook",
    fields: [
      { key: "url", label: "URL", placeholder: "https://example.com/hooks/cronlatch" },
      { key: "secret", label: "Signing secret (optional)", secret: true, placeholder: "whsec_…", hint: "With a secret, every delivery is signed using Standard Webhooks so your receiver can verify it. Copy it to your receiver before saving; afterwards it is only shown masked." },
    ],
    help: <>cronlatch POSTs JSON for down, recovery and reminder events. Payloads are documented in the API reference.</>,
  },
  email: { label: "Email", fields: [{ key: "to", label: "Recipients", list: true, placeholder: "ops@example.com, me@example.com" }], help: <>Needs email sending configured on the server (Cloudflare Email Sending or a Resend key).</> },
};

function randomSecret(): string {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return `whsec_${btoa(String.fromCharCode(...b))}`;
}

export function ChannelsPage() {
  const { can, toast, meta, refreshMeta } = useApp();
  const list = useAsync(() => api.get<Channel[]>("/channels"), []);
  const [editing, setEditing] = useState<Channel | "new" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const confirm = useConfirm();

  const act = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    try { await fn(); if (ok) toast(ok); await list.reload(); }
    catch (e) { toast((e as Error).message, "error"); }
    finally { setBusy(null); }
  };
  const test = (c: Channel) => act(`test-${c.id}`, async () => {
    const r = await api.post<{ ok: boolean; error?: string }>(`/channels/${c.id}/test`);
    if (r.ok) toast(`Test alert sent to ${c.name}`); else toast(`Test failed: ${r.error ?? "unknown error"}`, "error");
  });

  if (list.loading && !list.data) return <Loading />;
  const channels = list.data ?? [];
  return (
    <>
      <PageHead title="Alert channels" subtitle="Where cronlatch tells you that something is down, and when it recovers."
        actions={can("write") && channels.length ? <Button variant="primary" onClick={() => setEditing("new")}>Add channel</Button> : null} />
      <ErrorBox error={list.error} onRetry={list.reload} />
      {channels.length === 0 ? (
        <Empty title="No alert channels yet" action={can("write") ? <Button variant="primary" onClick={() => setEditing("new")}>Add your first channel</Button> : null}>
          Without a channel, monitors still track status here, but nobody is told when something breaks.
        </Empty>
      ) : (
        <div class="cards">
          {channels.map((c) => (
            <Card class={c.enabled ? "" : "disabled"} title={<span class="row gap-s">{c.name}<span class="tag tag-kind">{KINDS[c.kind]?.label ?? c.kind}</span>{c.isDefault ? <span class="tag" title="Attached to new monitors automatically">default</span> : null}{c.enabled ? null : <span class="tag">disabled</span>}</span>}
              actions={can("write") ? <>
                <Button busy={busy === `test-${c.id}`} onClick={() => test(c)}>Send test</Button>
                <Button variant="ghost" onClick={() => setEditing(c)}>Edit</Button>
                <Button variant="ghost" class="text-danger" onClick={async () => {
                  if (await confirm.ask("Delete channel?", <p>“{c.name}” will be removed from every monitor.</p>, "Delete")) await act(`del-${c.id}`, () => api.del(`/channels/${c.id}`), "Channel deleted");
                }}>Delete</Button>
              </> : null}>
              <dl class="dl">
                {KINDS[c.kind]?.fields.map((fd) => <><dt>{fd.label}</dt><dd class="mono small truncate">{Array.isArray(c.config[fd.key]) ? (c.config[fd.key] as string[]).join(", ") : String(c.config[fd.key] ?? "—")}</dd></>)}
              </dl>
              {c.kind === "email" && !meta.settings?.emailConfigured ? <p class="text-warn small">Email sending is not configured on this server, so these alerts can't be delivered.</p> : null}
            </Card>
          ))}
        </div>
      )}
      {editing ? <ChannelEditor channel={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={async () => { setEditing(null); await list.reload(); await refreshMeta(); }} /> : null}
      {confirm.el}
    </>
  );
}

function ChannelEditor({ channel, onClose, onSaved }: { channel: Channel | null; onClose(): void; onSaved(): void }) {
  const { toast } = useApp();
  const [kind, setKind] = useState<ChannelKind>(channel?.kind ?? "telegram");
  const [name, setName] = useState(channel?.name ?? "");
  const [config, setConfig] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(channel?.config ?? {})) out[k] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
    return out;
  });
  const [isDefault, setIsDefault] = useState(channel?.isDefault ?? true);
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const [attachToAll, setAttachToAll] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const info = KINDS[kind];

  const save = async (e?: Event) => {
    e?.preventDefault();
    setSaving(true); setError(null); setFieldErrors({});
    const cfg: Record<string, unknown> = {};
    for (const fd of info.fields) {
      const v = (config[fd.key] ?? "").trim();
      if (fd.list) cfg[fd.key] = v.split(/[,\s]+/).filter(Boolean);
      else if (v) cfg[fd.key] = v;
    }
    try {
      if (channel) await api.patch(`/channels/${channel.id}`, { name: name.trim() || info.label, config: cfg, isDefault, enabled });
      else await api.post("/channels", { kind, name: name.trim() || info.label, config: cfg, isDefault, attachToAll });
      toast(channel ? "Channel saved" : "Channel added");
      onSaved();
    } catch (err) {
      if (err instanceof ApiError) setFieldErrors(err.fieldErrors());
      setError(err as Error);
    } finally { setSaving(false); }
  };

  return (
    <Modal title={channel ? `Edit ${channel.name}` : "Add alert channel"} open onClose={onClose}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" busy={saving} onClick={() => save()}>{channel ? "Save" : "Add channel"}</Button></>}>
      <form onSubmit={save} class="stack">
        {!channel ? (
          <div class="segmented wrap" role="radiogroup" aria-label="Channel type">
            {(Object.keys(KINDS) as ChannelKind[]).map((k) => (
              <label class={kind === k ? "active" : ""}><input type="radio" name="ckind" checked={kind === k} onChange={() => { setKind(k); setConfig({}); }} />{KINDS[k].label}</label>
            ))}
          </div>
        ) : null}
        <p class="hint">{info.help}</p>
        <Field label="Name" id="cname"><input id="cname" value={name} placeholder={info.label} onInput={(e) => setName(e.currentTarget.value)} /></Field>
        {info.fields.map((fd) => (
          <Field label={fd.label} id={`cfg-${fd.key}`} error={fieldErrors[`config.${fd.key}`] ?? fieldErrors[fd.key]} hint={fd.hint ?? (fd.secret && channel ? "Leave as is to keep the saved value." : undefined)}>
            <div class="row gap-s">
              <input id={`cfg-${fd.key}`} class="mono grow" type={(fd.secret && kind !== "webhook" && !(config[fd.key] ?? "").includes(MASK) ? "password" : "text") as "text"} autoComplete="off" placeholder={fd.placeholder}
                value={config[fd.key] ?? ""} onInput={(e) => setConfig({ ...config, [fd.key]: e.currentTarget.value })} />
              {kind === "webhook" && fd.key === "secret" ? <Button onClick={() => setConfig({ ...config, secret: randomSecret() })}>Generate</Button> : null}
            </div>
          </Field>
        ))}
        <Toggle checked={isDefault} onChange={setIsDefault} label="Use for new monitors" hint="Attached automatically to monitors you create from now on." />
        {!channel ? <Toggle checked={attachToAll} onChange={setAttachToAll} label="Attach to all existing monitors" /> : <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />}
        <ErrorBox error={error} />
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
