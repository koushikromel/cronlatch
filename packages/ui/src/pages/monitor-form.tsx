// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useMemo, useState } from "preact/hooks";
import { api, ApiError, qs } from "../api";
import { Button, Card, ErrorBox, Field, KeyValueEditor, Loading, PageHead, Toggle } from "../components";
import { dateTime } from "../format";
import { allTimezones, CRON_PRESETS, emptyForm, formFromMonitor, METHODS_WITH_BODY, payloadFromForm, validateForm, type MonitorForm, type Unit } from "../monitor-model";
import { navigate, setNavigationGuard, useLocation } from "../router";
import { useApp, useAsync, useDebounced } from "../state";
import type { Assertion, Channel, Monitor } from "../types";

const UNITS: [Unit, string][] = [[60, "minutes"], [3600, "hours"], [86400, "days"]];

export function MonitorFormPage({ id }: { id?: string }) {
  const { query } = useLocation();
  const channels = useAsync(() => api.get<Channel[]>("/channels"), []);
  const existing = useAsync(() => (id ? api.get<Monitor>(`/monitors/${id}`) : Promise.resolve(null)), [id]);
  if (channels.loading || existing.loading) return <Loading />;
  if (channels.error || existing.error) return <ErrorBox error={channels.error ?? existing.error} onRetry={() => { void channels.reload(); void existing.reload(); }} />;
  const initial = existing.data ? formFromMonitor(existing.data) : emptyForm(query.get("kind") === "job" ? "job" : "heartbeat", channels.data ?? []);
  return <Editor key={id ?? "new"} id={id} initial={initial} channels={channels.data ?? []} />;
}

function Editor({ id, initial, channels }: { id?: string; initial: MonitorForm; channels: Channel[] }) {
  const { toast, refreshMeta, meta } = useApp();
  const [f, setF] = useState<MonitorForm>(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<Error | null>(null);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof MonitorForm>(k: K, v: MonitorForm[K]) => setF((p) => ({ ...p, [k]: v }));
  const dirty = useMemo(() => JSON.stringify(f) !== JSON.stringify(initial), [f, initial]);
  const create = !id;

  useEffect(() => {
    setNavigationGuard(dirty ? () => confirm("Discard unsaved changes?") : null);
    const before = (e: BeforeUnloadEvent) => { if (dirty) e.preventDefault(); };
    window.addEventListener("beforeunload", before);
    return () => { window.removeEventListener("beforeunload", before); setNavigationGuard(null); };
  }, [dirty]);

  const save = async (e: Event) => {
    e.preventDefault();
    const v = validateForm(f);
    setErrors(v); setServerError(null);
    if (Object.keys(v).length) { document.querySelector(".has-error")?.scrollIntoView({ block: "center" }); return; }
    setSaving(true);
    try {
      const body = payloadFromForm(f, create);
      const m = create ? await api.post<Monitor>("/monitors", body) : await api.patch<Monitor>(`/monitors/${id}`, body);
      setNavigationGuard(null);
      toast(create ? "Monitor created" : "Saved");
      await refreshMeta();
      navigate(`/monitors/${m.id}`);
    } catch (err) {
      if (err instanceof ApiError && err.code === "invalid" && Object.keys(err.fieldErrors()).length) setErrors(err.fieldErrors());
      setServerError(err as Error);
    } finally { setSaving(false); }
  };

  const err = (k: string) => errors[k];
  const minInterval = meta.usage?.limits.minIntervalSec;
  return (
    <form onSubmit={save} noValidate>
      <PageHead
        back={id ? { href: `/monitors/${id}`, label: "Back" } : { href: "/", label: "Monitors" }}
        title={create ? (f.kind === "job" ? "New scheduled job" : "New heartbeat") : `Edit ${initial.name}`}
        actions={<><a class="btn btn-ghost" href={id ? `/monitors/${id}` : "/"}>Cancel</a><Button type="submit" variant="primary" busy={saving}>{create ? "Create monitor" : "Save changes"}</Button></>}
      />
      {serverError ? <ErrorBox error={serverError} /> : null}
      <div class="form-grid">
        <div class="stack">
          {create ? (
            <Card title="Type">
              <div class="segmented" role="radiogroup" aria-label="Monitor type">
                {(["heartbeat", "job"] as const).map((k) => (
                  <label class={f.kind === k ? "active" : ""}>
                    <input type="radio" name="kind" checked={f.kind === k} onChange={() => setF({ ...emptyForm(k, channels), name: f.name, description: f.description, tags: f.tags })} />
                    <strong>{k === "heartbeat" ? "Heartbeat" : "Scheduled job"}</strong>
                    <span class="small muted">{k === "heartbeat" ? "Your job pings cronlatch" : "cronlatch calls your URL"}</span>
                  </label>
                ))}
              </div>
            </Card>
          ) : null}
          <Card title="Basics">
            <Field label="Name" id="name" error={err("name")}><input id="name" value={f.name} maxLength={100} placeholder={f.kind === "job" ? "Nightly invoice run" : "Database backup"} onInput={(e) => set("name", e.currentTarget.value)} /></Field>
            <Field label="Description" id="desc" error={err("description")} hint="Optional. Shown in alerts."><input id="desc" value={f.description} maxLength={500} onInput={(e) => set("description", e.currentTarget.value)} /></Field>
            <Field label="Tags" id="tags" error={err("tags")} hint="Comma separated, e.g. prod, nightly"><input id="tags" value={f.tags} onInput={(e) => set("tags", e.currentTarget.value)} /></Field>
          </Card>

          {f.kind === "job" ? <RequestCard f={f} set={set} err={err} /> : null}

          <ScheduleCard f={f} set={set} err={err} minInterval={minInterval} />
        </div>
        <div class="stack">
          <Card title="Alerting">
            <Field label="Alert after" id="thr" hint="Consecutive failures before an alert is sent.">
              <select id="thr" value={f.failureThreshold} onChange={(e) => set("failureThreshold", Number(e.currentTarget.value))}>
                {[1, 2, 3, 5, 10].map((n) => <option value={n}>{n === 1 ? "the first failure" : `${n} failures in a row`}</option>)}
              </select>
            </Field>
            <Field label="Remind while down" id="remind">
              <select id="remind" value={f.remindEveryMin} onChange={(e) => set("remindEveryMin", Number(e.currentTarget.value))}>
                {[[0, "Never"], [15, "Every 15 minutes"], [60, "Every hour"], [240, "Every 4 hours"], [1440, "Every day"]].map(([v, l]) => <option value={v}>{l}</option>)}
              </select>
            </Field>
            <Toggle checked={f.notifyRecovery} onChange={(v) => set("notifyRecovery", v)} label="Notify on recovery" />
            <div class="field">
              <span class="label">Send alerts to</span>
              {channels.length === 0 ? <p class="hint">No channels yet. <a href="/channels">Add Telegram, Slack, Discord, email or a webhook</a>, then attach it here.</p> : (
                <div class="checks">
                  {channels.map((c) => (
                    <label class="check">
                      <input type="checkbox" checked={f.channelIds.includes(c.id)} onChange={(e) => set("channelIds", e.currentTarget.checked ? [...f.channelIds, c.id] : f.channelIds.filter((x) => x !== c.id))} />
                      <span>{c.name} <span class="muted small">{c.kind}{c.enabled ? "" : " · disabled"}</span></span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </Card>
          {f.kind === "heartbeat" ? (
            <Card title="Run time">
              <Field label="Maximum run time" id="maxrt" hint="Optional. If a /start ping isn't followed by a success within this time, the run counts as failed. Defaults to the grace period.">
                <div class="row gap-s">
                  <input id="maxrt" type="number" min={1} class="num" value={f.maxRuntimeValue ?? ""} placeholder="—" onInput={(e) => set("maxRuntimeValue", e.currentTarget.value ? Number(e.currentTarget.value) : null)} />
                  <UnitSelect value={f.maxRuntimeUnit} onChange={(u) => set("maxRuntimeUnit", u)} label="Maximum run time unit" />
                </div>
              </Field>
            </Card>
          ) : null}
        </div>
      </div>
    </form>
  );
}

type Setter = <K extends keyof MonitorForm>(k: K, v: MonitorForm[K]) => void;

function UnitSelect({ value, onChange, label }: { value: Unit; onChange(u: Unit): void; label: string }) {
  return <select aria-label={label} value={value} onChange={(e) => onChange(Number(e.currentTarget.value) as Unit)}>{UNITS.map(([u, l]) => <option value={u}>{l}</option>)}</select>;
}

function ScheduleCard({ f, set, err, minInterval }: { f: MonitorForm; set: Setter; err(k: string): string | undefined; minInterval: number | undefined }) {
  const cron = useDebounced(f.cron, 300);
  const tz = useDebounced(f.tz, 300);
  const [preview, setPreview] = useState<{ valid: boolean; error: string | null; description: string | null; runs: string[] } | null>(null);
  const zones = useMemo(() => allTimezones(), []);
  useEffect(() => {
    if (f.scheduleKind !== "cron" || !cron.trim()) { setPreview(null); return; }
    let live = true;
    api.get<typeof preview>(`/tools/cron-preview${qs({ cron, tz, n: 5 })}`).then((p) => live && setPreview(p)).catch(() => live && setPreview(null));
    return () => { live = false; };
  }, [cron, tz, f.scheduleKind]);
  return (
    <Card title="Schedule">
      <div class="segmented compact" role="radiogroup" aria-label="Schedule type">
        <label class={f.scheduleKind === "period" ? "active" : ""}><input type="radio" name="sk" checked={f.scheduleKind === "period"} onChange={() => set("scheduleKind", "period")} />Every…</label>
        <label class={f.scheduleKind === "cron" ? "active" : ""}><input type="radio" name="sk" checked={f.scheduleKind === "cron"} onChange={() => set("scheduleKind", "cron")} />Cron expression</label>
      </div>
      {f.scheduleKind === "period" ? (
        <Field label={f.kind === "job" ? "Run every" : "Expect a ping every"} id="period" error={err("schedule.periodSec") ?? err("schedule")} hint={minInterval ? `Minimum ${Math.round(minInterval / 60)} minute${minInterval === 60 ? "" : "s"}.` : undefined}>
          <div class="row gap-s">
            <input id="period" type="number" min={1} class="num" value={f.periodValue} onInput={(e) => set("periodValue", Number(e.currentTarget.value))} />
            <UnitSelect value={f.periodUnit} onChange={(u) => set("periodUnit", u)} label="Period unit" />
          </div>
        </Field>
      ) : (
        <>
          <Field label="Cron expression" id="cron" error={err("schedule.cron") ?? (preview && !preview.valid ? preview.error ?? undefined : undefined)}
            hint={preview?.valid ? <span class="text-ok">{preview.description ?? "Valid expression"}</span> : "minute hour day-of-month month day-of-week"}>
            <input id="cron" class="mono" value={f.cron} spellcheck={false} autoComplete="off" onInput={(e) => set("cron", e.currentTarget.value)} />
          </Field>
          <div class="chips small" role="group" aria-label="Cron presets">
            {CRON_PRESETS.map(([c, l]) => <button type="button" class={`chip ${f.cron === c ? "active" : ""}`} onClick={() => set("cron", c)}>{l}</button>)}
          </div>
          <Field label="Time zone" id="tz" hint="Runs follow this zone, including daylight-saving changes.">
            <select id="tz" value={f.tz} onChange={(e) => set("tz", e.currentTarget.value)}>
              {(zones.includes(f.tz) ? zones : [f.tz, ...zones]).map((z) => <option value={z}>{z}</option>)}
            </select>
          </Field>
          {preview?.valid && preview.runs.length ? (
            <div class="preview">
              <span class="small muted">Next runs (your local time):</span>
              <ol>{preview.runs.map((r) => <li>{dateTime(Date.parse(r))}</li>)}</ol>
            </div>
          ) : null}
        </>
      )}
      <Field label="Grace period" id="grace" error={err("graceSec")} hint={f.kind === "job" ? "Extra time before a run that is still retrying counts as down." : "How late a ping may be before the monitor is marked down."}>
        <div class="row gap-s">
          <input id="grace" type="number" min={0} class="num" value={f.graceValue} onInput={(e) => set("graceValue", Number(e.currentTarget.value))} />
          <UnitSelect value={f.graceUnit} onChange={(u) => set("graceUnit", u)} label="Grace unit" />
        </div>
      </Field>
    </Card>
  );
}

function RequestCard({ f, set, err }: { f: MonitorForm; set: Setter; err(k: string): string | undefined }) {
  const [advanced, setAdvanced] = useState(f.headers.length > 0 || f.secretHeaders.length > 0 || f.assertions.length > 0);
  return (
    <Card title="Request">
      <Field label="URL" id="url" error={err("job.url")} hint="cronlatch sends this request on schedule. Private and local addresses are blocked unless the server allows them.">
        <div class="row gap-s">
          <select aria-label="Method" value={f.method} onChange={(e) => set("method", e.currentTarget.value)} class="method-select">
            {["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].map((m) => <option>{m}</option>)}
          </select>
          <input id="url" type="url" class="mono grow" value={f.url} placeholder="https://api.example.com/tasks/nightly" onInput={(e) => set("url", e.currentTarget.value)} />
        </div>
      </Field>
      {METHODS_WITH_BODY.has(f.method) ? (
        <Field label="Body" id="body" error={err("job.body")} hint="Optional. Sent as-is; add a Content-Type header if needed.">
          <textarea id="body" class="mono" rows={4} value={f.body} onInput={(e) => set("body", e.currentTarget.value)} />
        </Field>
      ) : null}
      <div class="row gap-m wrap">
        <Field label="Timeout" id="timeout" error={err("job.timeoutMs")}>
          <div class="row gap-s"><input id="timeout" type="number" min={1} max={30} class="num" value={f.timeoutSec} onInput={(e) => set("timeoutSec", Number(e.currentTarget.value))} /><span class="muted">seconds</span></div>
        </Field>
        <Field label="Retries" id="retries" error={err("job.retries")}>
          <select id="retries" value={f.retries} onChange={(e) => set("retries", Number(e.currentTarget.value))}>{[0, 1, 2, 3, 4, 5].map((n) => <option value={n}>{n === 0 ? "No retries" : n}</option>)}</select>
        </Field>
        {f.retries ? (
          <Field label="First retry after" id="backoff" error={err("job.retryBackoffSec")}>
            <div class="row gap-s"><input id="backoff" type="number" min={5} class="num" value={f.retryBackoffSec} onInput={(e) => set("retryBackoffSec", Number(e.currentTarget.value))} /><span class="muted">s, then doubling</span></div>
          </Field>
        ) : null}
      </div>
      <Toggle checked={f.sign} onChange={(v) => set("sign", v)} label="Sign requests" hint="Adds Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature) so your endpoint can verify the call came from cronlatch." />
      <button type="button" class="link" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>{advanced ? "▾" : "▸"} Headers and response checks</button>
      {advanced ? (
        <div class="stack">
          <Field label="Headers" error={err("job.headers")}><KeyValueEditor label="Header" value={f.headers} onChange={(v) => set("headers", v)} /></Field>
          <Field label="Secret headers" error={err("job.secretHeaders")} hint="Encrypted at rest and never shown again, e.g. Authorization: Bearer …. Leave a masked value unchanged to keep it.">
            <KeyValueEditor label="Secret header" secret value={f.secretHeaders} onChange={(v) => set("secretHeaders", v)} />
          </Field>
          <AssertionsEditor value={f.assertions} onChange={(v) => set("assertions", v)} error={err("job.assertions")} />
        </div>
      ) : null}
    </Card>
  );
}

const ASSERTION_TYPES: [Assertion["type"], string][] = [
  ["status", "Status code is"], ["body_contains", "Body contains"], ["body_not_contains", "Body does not contain"],
  ["body_regex", "Body matches regex"], ["json_path", "JSON field equals"], ["max_duration", "Responds within (ms)"],
];
function blankAssertion(t: Assertion["type"]): Assertion {
  switch (t) {
    case "status": return { type: "status", in: [200] };
    case "body_contains": return { type: "body_contains", value: "" };
    case "body_not_contains": return { type: "body_not_contains", value: "" };
    case "body_regex": return { type: "body_regex", pattern: "" };
    case "json_path": return { type: "json_path", path: "", equals: true };
    case "max_duration": return { type: "max_duration", ms: 5000 };
  }
}
function parseEquals(s: string): string | number | boolean | null {
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null") return null;
  if (s.trim() !== "" && !Number.isNaN(Number(s))) return Number(s);
  return s;
}

function AssertionsEditor({ value, onChange, error }: { value: Assertion[]; onChange(v: Assertion[]): void; error?: string | undefined }) {
  const upd = (i: number, a: Assertion) => onChange(value.map((x, k) => (k === i ? a : x)));
  return (
    <Field label="Response checks" error={error} hint="All must pass for a run to count as a success. With no checks, any 2xx status passes.">
      <div class="stack-s">
        {value.map((a, i) => (
          <div class="kv-row">
            <select aria-label={`Check ${i + 1} type`} value={a.type} onChange={(e) => upd(i, blankAssertion(e.currentTarget.value as Assertion["type"]))}>
              {ASSERTION_TYPES.map(([t, l]) => <option value={t}>{l}</option>)}
            </select>
            {a.type === "status" ? <input aria-label="Status codes" placeholder="200, 204" value={a.in.join(", ")} onInput={(e) => upd(i, { type: "status", in: e.currentTarget.value.split(/[,\s]+/).filter(Boolean).map(Number).filter((n) => Number.isInteger(n)) })} /> : null}
            {a.type === "body_contains" || a.type === "body_not_contains" ? <input aria-label="Text" value={a.value} onInput={(e) => upd(i, { ...a, value: e.currentTarget.value })} /> : null}
            {a.type === "body_regex" ? <input aria-label="Pattern" class="mono" value={a.pattern} onInput={(e) => upd(i, { ...a, pattern: e.currentTarget.value })} /> : null}
            {a.type === "json_path" ? (
              <>
                <input aria-label="JSON path" class="mono" placeholder="data.status" value={a.path} onInput={(e) => upd(i, { ...a, path: e.currentTarget.value })} />
                <input aria-label="Expected value" class="mono" placeholder="ok" value={a.equals === null ? "null" : String(a.equals)} onInput={(e) => upd(i, { ...a, equals: parseEquals(e.currentTarget.value) })} />
              </>
            ) : null}
            {a.type === "max_duration" ? <input aria-label="Milliseconds" type="number" min={1} value={a.ms} onInput={(e) => upd(i, { type: "max_duration", ms: Number(e.currentTarget.value) })} /> : null}
            <button type="button" class="icon-btn" aria-label={`Remove check ${i + 1}`} onClick={() => onChange(value.filter((_, k) => k !== i))}>×</button>
          </div>
        ))}
        {value.length < 10 ? <Button variant="ghost" onClick={() => onChange([...value, blankAssertion("status")])}>+ Add check</Button> : null}
      </div>
    </Field>
  );
}
