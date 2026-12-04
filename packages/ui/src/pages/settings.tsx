// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "preact/hooks";
import { api } from "../api";
import { Button, Card, CodeBlock, CopyField, ErrorBox, Field, Modal, PageHead, Toggle, useConfirm } from "../components";
import { ago, dateTime, duration, plural } from "../format";
import { useApp, useAsync, useNow } from "../state";
import type { Token } from "../types";

export function SettingsPage() {
  const { can, meta } = useApp();
  useEffect(() => { if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView(); }, []);
  return (
    <>
      <PageHead title="Settings" subtitle={`cronlatch ${meta.version} · ${meta.mode === "selfhost" ? "self-hosted" : meta.mode}`} />
      <div class="grid-2">
        <div class="stack">
          <GeneralCard />
          {can("admin") ? <SigningCard /> : null}
          <DataCard />
        </div>
        <div class="stack">
          <UsageCard />
          {can("admin") ? <TokensCard /> : null}
        </div>
      </div>
    </>
  );
}

function GeneralCard() {
  const { meta, refreshMeta, toast, can } = useApp();
  const s = meta.settings!;
  const [name, setName] = useState(s.instanceName);
  const [history, setHistory] = useState(s.historyMode);
  const [error, setError] = useState<Error | null>(null);
  const [saving, setSaving] = useState(false);
  const dirty = name !== s.instanceName || history !== s.historyMode;
  const save = async (e: Event) => {
    e.preventDefault(); setSaving(true); setError(null);
    try { await api.patch("/settings", { instanceName: name.trim(), historyMode: history }); await refreshMeta(); toast("Settings saved"); }
    catch (err) { setError(err as Error); } finally { setSaving(false); }
  };
  return (
    <Card title="General">
      <form onSubmit={save} class="stack">
        <Field label="Instance name" id="iname" hint="Shown in the sidebar and in alerts."><input id="iname" value={name} maxLength={60} disabled={!can("admin")} onInput={(e) => setName(e.currentTarget.value)} /></Field>
        <Toggle checked={history === "changes"} onChange={(v) => setHistory(v ? "changes" : "full")} label="Only record changes in history"
          hint="Skip storing successful pings and runs that don't change status. Uses far less storage on busy monitors; failures and recoveries are always kept." />
        <div class="row between">
          <span class="small muted">Email alerts: {s.emailConfigured ? `configured (${s.emailProvider})` : "not configured"}</span>
          {can("admin") ? <Button type="submit" variant="primary" busy={saving} disabled={!dirty}>Save</Button> : null}
        </div>
        <ErrorBox error={error} />
      </form>
    </Card>
  );
}

function SigningCard() {
  const { toast } = useApp();
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const confirm = useConfirm();
  const reveal = async () => { setBusy(true); try { setSecret((await api.post<{ secret: string }>("/settings/signing-secret/reveal")).secret); } catch (e) { toast((e as Error).message, "error"); } finally { setBusy(false); } };
  const rotate = async () => {
    if (!(await confirm.ask("Rotate the signing secret?", <p>Endpoints that verify signatures will reject cronlatch's requests until you update them with the new secret.</p>, "Rotate"))) return;
    setBusy(true); try { setSecret((await api.post<{ secret: string }>("/settings/signing-secret/rotate")).secret); toast("Signing secret rotated"); } catch (e) { toast((e as Error).message, "error"); } finally { setBusy(false); }
  };
  return (
    <Card title="Request signing" class="anchor">
      <span id="signing" />
      <p class="muted small">Scheduled jobs are signed with <a href="https://www.standardwebhooks.com/" target="_blank" rel="noopener">Standard Webhooks</a> headers. Verify them with this secret (any Standard Webhooks library works, or <code>verifyRequest</code> from the cronlatch SDK).</p>
      {secret ? <CopyField label="Signing secret" value={secret} /> : null}
      <div class="row gap-s">
        {!secret ? <Button busy={busy} onClick={reveal}>Reveal secret</Button> : null}
        <Button variant="ghost" busy={busy} onClick={rotate}>Rotate</Button>
      </div>
      {secret ? <CodeBlock code={`// Node / Workers / Deno / Bun\nimport { verifyRequest } from "cronlatch";\n\nconst ok = await verifyRequest(request, process.env.CRONLATCH_SIGNING_SECRET);\nif (!ok) return new Response("bad signature", { status: 401 });`} /> : null}
      {confirm.el}
    </Card>
  );
}

function UsageCard() {
  const { meta } = useApp();
  const u = meta.usage;
  if (!u) return null;
  const row = (label: string, used: number, max: number) => {
    const pct = Math.min(100, Math.round((used / Math.max(1, max)) * 100));
    return (
      <div class="usage-row">
        <div class="row between small"><span>{label}</span><span>{used} / {max}</span></div>
        <div class={`meter ${pct >= 100 ? "full" : pct >= 80 ? "high" : ""}`} role="progressbar" aria-label={label} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${pct}%` }} /></div>
      </div>
    );
  };
  return (
    <Card title="Usage and limits">
      {row("Monitors", u.monitors, u.limits.maxMonitors)}
      {row("Scheduled jobs", u.jobs, u.limits.maxJobs)}
      <dl class="dl">
        <dt>This month</dt><dd>{plural(u.pings, "ping")} · {plural(u.runs, "job run")} ({u.period})</dd>
        <dt>Shortest interval</dt><dd>{duration(u.limits.minIntervalSec)}</dd>
        <dt>History kept</dt><dd>{u.limits.retentionDays} days</dd>
      </dl>
      {meta.mode === "selfhost" ? <p class="hint">Self-hosted limits come from your Worker's variables (<code>LIMIT_MAX_MONITORS</code>, <code>LIMIT_MAX_JOBS</code>, <code>LIMIT_MIN_INTERVAL_SEC</code>, <code>RETENTION_DAYS</code>).</p> : null}
    </Card>
  );
}

function TokensCard() {
  const { toast } = useApp();
  const now = useNow();
  const list = useAsync(() => api.get<Token[]>("/tokens"), []);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [write, setWrite] = useState(true);
  const [created, setCreated] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const confirm = useConfirm();
  const create = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api.post<{ token: string }>("/tokens", { name: name.trim() || "API token", scopes: write ? ["read", "write"] : ["read"] });
      setCreated(r.token); setName(""); await list.reload();
    } catch (e) { setError(e as Error); } finally { setBusy(false); }
  };
  return (
    <Card title="API tokens" actions={<Button onClick={() => { setOpen(true); setCreated(null); }}>New token</Button>}>
      <p class="muted small">For the CLI, SDKs, CI and scripts. Tokens can't manage other tokens or reveal secrets.</p>
      <ErrorBox error={list.error} />
      {(list.data ?? []).length === 0 ? <p class="muted">No tokens yet.</p> : (
        <ul class="list">
          {(list.data ?? []).map((t) => (
            <li class="row between">
              <div><strong>{t.name}</strong> <span class="mono small muted">{t.prefix}…</span> <span class="tag">{t.scopes.join(" + ")}</span>
                <div class="small muted">created {dateTime(t.createdAt)} · last used {ago(t.lastUsedAt, now)}</div></div>
              <Button variant="ghost" class="text-danger" onClick={async () => {
                if (await confirm.ask("Revoke token?", <p>Anything using “{t.name}” stops working immediately.</p>, "Revoke")) {
                  try { await api.del(`/tokens/${t.id}`); toast("Token revoked"); await list.reload(); } catch (e) { toast((e as Error).message, "error"); }
                }
              }}>Revoke</Button>
            </li>
          ))}
        </ul>
      )}
      <Modal title={created ? "Token created" : "New API token"} open={open} onClose={() => setOpen(false)}
        footer={created ? <Button variant="primary" onClick={() => setOpen(false)}>Done</Button> : <><Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button><Button variant="primary" busy={busy} onClick={create}>Create</Button></>}>
        {created ? (
          <div class="stack">
            <div class="callout callout-warn">Copy it now. It won't be shown again.</div>
            <CopyField label="API token" value={created} />
            <CodeBlock code={`export CRONLATCH_URL=${location.origin}\nexport CRONLATCH_TOKEN=${created}\nnpx cronlatch monitors`} />
          </div>
        ) : (
          <div class="stack">
            <Field label="Name" id="tname" hint="So you know where it is used, e.g. “GitHub Actions”."><input id="tname" value={name} maxLength={100} onInput={(e) => setName(e.currentTarget.value)} /></Field>
            <Toggle checked={write} onChange={setWrite} label="Allow changes" hint="Off = read-only." />
            <ErrorBox error={error} />
          </div>
        )}
      </Modal>
      {confirm.el}
    </Card>
  );
}

function DataCard() {
  const { can, toast, refreshMeta } = useApp();
  const [secrets, setSecrets] = useState(false);
  const [keepSlugs, setKeepSlugs] = useState(true);
  const [result, setResult] = useState<{ monitors: number; channels: number; skipped: string[] } | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const onFile = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    setBusy(true); setError(null); setResult(null);
    try {
      const data = JSON.parse(await file.text());
      const r = await api.post<{ monitors: number; channels: number; skipped: string[] }>(`/import${keepSlugs ? "?keepSlugs=true" : ""}`, data);
      setResult(r); toast(`Imported ${r.monitors} monitors and ${r.channels} channels`); await refreshMeta();
    } catch (err) { setError(err instanceof SyntaxError ? new Error("That file isn't valid JSON.") : (err as Error)); }
    finally { setBusy(false); input.value = ""; }
  };
  return (
    <Card title="Export and import">
      <p class="muted small">Move between instances, or keep a backup. Exports include monitors, schedules, alert rules and channels.</p>
      {can("admin") ? <Toggle checked={secrets} onChange={setSecrets} label="Include secrets" hint="Channel tokens and secret headers, in plain text. Store the file safely." /> : null}
      <div class="row gap-s wrap">
        <a class="btn btn-default" href={`/api/v1/export${secrets ? "?secrets=true" : ""}`} download data-native>Download export</a>
        {can("write") ? (
          <label class={`btn btn-default ${busy ? "disabled" : ""}`}>
            {busy ? "Importing…" : "Import file…"}
            <input type="file" accept="application/json,.json" class="visually-hidden" onChange={onFile} disabled={busy} />
          </label>
        ) : null}
      </div>
      {can("write") ? <Toggle checked={keepSlugs} onChange={setKeepSlugs} label="Keep ping URLs" hint="Reuse the ping keys from the file when they are free, so existing scripts keep working after a move." /> : null}
      {result ? <div class="callout callout-ok">Imported {result.monitors} monitors and {result.channels} channels.{result.skipped.length ? ` Skipped: ${result.skipped.join("; ")}` : ""}</div> : null}
      <ErrorBox error={error} />
    </Card>
  );
}
