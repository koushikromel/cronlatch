// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "preact/hooks";
import { api, ApiError, qs } from "../api";
import { Button, Card, CodeBlock, CopyField, Empty, ErrorBox, Loading, PageHead, StatusPill, Tabs, useConfirm } from "../components";
import { ago, dateTime, duration, EVENT_LABEL, ms, plural } from "../format";
import { navigate } from "../router";
import { SNIPPET_TABS, snippet, type SnippetKey } from "../snippets";
import { useApp, useAsync, useNow } from "../state";
import { ALERT_LABEL } from "./alerts";
import type { AlertItem, Channel, EventItem, Incident, Monitor } from "../types";

interface RunReport { ok: boolean; statusCode: number | null; durationMs: number; failures: string[]; attempt: number; retryAt: number | null; body: string }

export function MonitorDetailPage({ id }: { id: string }) {
  const { can, toast, refreshMeta } = useApp();
  const now = useNow(5000);
  const mon = useAsync(() => api.get<Monitor>(`/monitors/${id}`), [id], 10_000);
  const channels = useAsync(() => api.get<Channel[]>("/channels"), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [run, setRun] = useState<RunReport | null>(null);
  const confirm = useConfirm();

  if (mon.loading && !mon.data) return <Loading />;
  if (mon.error && !mon.data) {
    if (mon.error instanceof ApiError && mon.error.status === 404) return <><PageHead title="Monitor not found" back={{ href: "/", label: "Monitors" }} /><Empty title="This monitor doesn't exist">It may have been deleted.</Empty></>;
    return <ErrorBox error={mon.error} onRetry={mon.reload} />;
  }
  const m = mon.data!;
  const act = async (name: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(name);
    try { await fn(); if (done) toast(done); await mon.reload(); }
    catch (e) { toast((e as Error).message, "error"); }
    finally { setBusy(null); }
  };
  const attached = (channels.data ?? []).filter((c) => m.channelIds.includes(c.id));
  const paused = m.status === "paused";

  return (
    <>
      <PageHead
        back={{ href: "/", label: "Monitors" }}
        title={<span class="row gap-s wrap">{m.name}<StatusPill status={m.status} /></span>}
        subtitle={<>{m.kind === "job" ? "Scheduled job" : "Heartbeat"} · {m.scheduleText}{m.description ? ` · ${m.description}` : ""}</>}
        actions={can("write") ? (
          <>
            {m.kind === "job" ? <Button variant="primary" busy={busy === "run"} onClick={() => act("run", async () => { const r = await api.post<RunReport>(`/monitors/${id}/run`); setRun(r); })}>Run now</Button> : null}
            <Button busy={busy === "pause"} onClick={() => act("pause", () => api.post(`/monitors/${id}/${paused ? "resume" : "pause"}`), paused ? "Resumed" : "Paused")}>{paused ? "Resume" : "Pause"}</Button>
            <a class="btn btn-default" href={`/monitors/${id}/edit`}>Edit</a>
            <Button variant="ghost" class="text-danger" onClick={async () => {
              if (await confirm.ask("Delete monitor?", <p>“{m.name}” and its history will be deleted. Anything still pinging its URL will get 404s.</p>, "Delete"))
                await act("delete", async () => { await api.del(`/monitors/${id}`); await refreshMeta(); navigate("/"); }, "Monitor deleted");
            }}>Delete</Button>
          </>
        ) : null}
      />
      {m.status === "suspended" ? <div class="callout callout-warn"><strong>Suspended.</strong> {m.suspendedReason === "limit" ? "This instance is over its monitor limit, so this monitor is not checked. It resumes automatically when there is room." : m.suspendedReason === "interval" ? "Its schedule runs more often than this instance allows. Edit the schedule to resume it." : m.suspendedReason}</div> : null}
      {run ? (
        <div class={`callout ${run.ok ? "callout-ok" : "callout-danger"}`} role="status">
          <strong>{run.ok ? "Run succeeded" : "Run failed"}</strong>
          <span>{run.statusCode !== null ? `HTTP ${run.statusCode}` : "No response"} in {ms(run.durationMs)}{run.failures.length ? ` · ${run.failures.join("; ")}` : ""}</span>
          <button type="button" class="icon-btn" aria-label="Dismiss" onClick={() => setRun(null)}>×</button>
        </div>
      ) : null}

      <div class="stats">
        <Stat label="Last signal" value={ago(m.lastPingAt, now)} title={dateTime(m.lastPingAt)} />
        <Stat label={m.kind === "job" ? "Next run" : "Expected by"} value={paused || m.status === "suspended" ? "—" : m.status === "late" ? <span class="text-warn">overdue</span> : ago(m.nextDueAt, now)} title={dateTime(m.nextDueAt)} />
        <Stat label="Last duration" value={ms(m.lastDurationMs)} />
        <Stat label="Grace period" value={m.graceSec ? duration(m.graceSec) : "none"} />
        <Stat label={`This month (${m.usage.period ?? "—"})`} value={m.kind === "job" ? plural(m.usage.runs, "run") : plural(m.usage.pings, "ping")} />
      </div>

      <div class="grid-2">
        <div class="stack">
          {m.kind === "heartbeat" && m.pingUrl ? <PingCard m={m} onRotate={async () => {
            if (await confirm.ask("Issue a new ping URL?", <p>The current URL stops working immediately. Update every script that uses it.</p>, "Rotate URL"))
              await act("rotate", () => api.post(`/monitors/${id}/rotate-key`), "New ping URL issued");
          }} canWrite={can("write")} /> : null}
          {m.kind === "job" && m.job ? <JobCard m={m} /> : null}
          <EventsCard id={id} key={`${id}-${m.lastPingAt}`} />
        </div>
        <div class="stack">
          <Card title="Alerts">
            <dl class="dl">
              <dt>Channels</dt>
              <dd>{attached.length ? attached.map((c) => <span class="tag">{c.name}</span>) : <span class="text-warn">None. <a href="/channels">Add a channel</a> or attach one in Edit.</span>}</dd>
              <dt>Alert after</dt><dd>{m.alert.failureThreshold === 1 ? "the first failure" : `${m.alert.failureThreshold} consecutive failures`}</dd>
              <dt>Recovery</dt><dd>{m.alert.notifyRecovery ? "notify when it recovers" : "don't notify"}</dd>
              <dt>Reminders</dt><dd>{m.alert.remindEveryMin ? `every ${duration(m.alert.remindEveryMin * 60)} while down` : "off"}</dd>
            </dl>
          </Card>
          <IncidentsCard id={id} />
          <AlertsCard id={id} />
          <Card title="Status badge">
            <p class="muted small">Public, read-only. Shows the name and status only.</p>
            <img class="badge-img" src={`${m.badgeUrl}?v=${m.status}`} alt={`${m.name} status badge`} />
            <CopyField label="Badge markdown" value={`[![${m.name}](${m.badgeUrl})](${location.origin})`} />
          </Card>
          <Card title="Details">
            <dl class="dl">
              <dt>ID</dt><dd class="mono small">{m.id}</dd>
              <dt>Tags</dt><dd>{m.tags.length ? m.tags.map((t) => <a class="tag" href={`/?tag=${encodeURIComponent(t)}`}>{t}</a>) : "—"}</dd>
              <dt>Created</dt><dd>{dateTime(m.createdAt)}</dd>
              <dt>Updated</dt><dd>{dateTime(m.updatedAt)}</dd>
            </dl>
          </Card>
        </div>
      </div>
      {confirm.el}
    </>
  );
}

function Stat({ label, value, title }: { label: string; value: preact.ComponentChildren; title?: string }) {
  return <div class="stat" title={title}><div class="stat-label">{label}</div><div class="stat-value">{value}</div></div>;
}

function PingCard({ m, onRotate, canWrite }: { m: Monitor; onRotate(): void; canWrite: boolean }) {
  const [tab, setTab] = useState<SnippetKey>("curl");
  const cron = m.schedule.kind === "cron" ? m.schedule.cron : "0 * * * *";
  return (
    <Card title="Ping URL" actions={canWrite ? <Button variant="ghost" onClick={onRotate}>Rotate</Button> : null}>
      <CopyField label="Ping URL" value={m.pingUrl!} />
      <p class="hint">Append <code>/start</code>, <code>/fail</code> or an exit code like <code>/0</code> or <code>/1</code>. GET, POST and HEAD all work; with POST, the end of the body (up to 2 KB, e.g. your script's output) is stored with the event.</p>
      <Tabs tabs={SNIPPET_TABS} value={tab} onChange={(v) => setTab(v)} />
      <CodeBlock code={snippet(tab, m.pingUrl!, cron)} />
    </Card>
  );
}

function JobCard({ m }: { m: Monitor }) {
  const j = m.job!;
  const headerNames = [...Object.keys(j.headers), ...Object.keys(j.secretHeaders).map((k) => `${k} (secret)`)];
  return (
    <Card title="Request">
      <div class="request-line"><span class="method">{j.method}</span><span class="mono truncate" title={j.url}>{j.url}</span></div>
      <dl class="dl">
        <dt>Headers</dt><dd>{headerNames.length ? headerNames.join(", ") : "—"}</dd>
        <dt>Timeout</dt><dd>{ms(j.timeoutMs)}</dd>
        <dt>Retries</dt><dd>{j.retries ? `${j.retries}, ${duration(j.retryBackoffSec)} apart (doubling)` : "none"}</dd>
        <dt>Checks</dt><dd>{j.assertions.length ? j.assertions.map((a) => <div class="small">{describeAssertion(a)}</div>) : "status is 2xx"}</dd>
        <dt>Signed</dt><dd>{j.sign ? <>yes · <a href="/settings#signing">verify with the signing secret</a></> : "no"}</dd>
      </dl>
    </Card>
  );
}

export function describeAssertion(a: import("../types").Assertion): string {
  switch (a.type) {
    case "status": return `status is ${a.in.join(" or ")}`;
    case "body_contains": return `body contains “${a.value}”`;
    case "body_not_contains": return `body does not contain “${a.value}”`;
    case "body_regex": return `body matches /${a.pattern}/`;
    case "json_path": return `JSON ${a.path} = ${JSON.stringify(a.equals)}`;
    case "max_duration": return `responds within ${ms(a.ms)}`;
  }
}

function EventsCard({ id }: { id: string }) {
  const [pages, setPages] = useState<EventItem[][]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const first = useAsync(async () => {
    const r = await api.get<{ events: EventItem[]; nextBefore: number | null }>(`/monitors/${id}/events${qs({ limit: 50 })}`);
    setPages([]); setCursor(r.nextBefore);
    return r.events;
  }, [id]);
  const events = [...(first.data ?? []), ...pages.flat()];
  const more = async () => {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const r = await api.get<{ events: EventItem[]; nextBefore: number | null }>(`/monitors/${id}/events${qs({ limit: 50, before: cursor })}`);
      setPages((p) => [...p, r.events]); setCursor(r.nextBefore);
    } finally { setLoadingMore(false); }
  };
  return (
    <Card title="History" actions={<Button variant="ghost" onClick={first.reload}>Refresh</Button>}>
      {first.loading && !first.data ? <Loading /> : first.error ? <ErrorBox error={first.error} /> : events.length === 0 ? (
        <p class="muted">No events yet. They appear here as soon as the first ping or run arrives.</p>
      ) : (
        <>
          <div class="strip" aria-label="Recent results, oldest to newest">
            {events.filter((e) => e.ok !== null).slice(0, 60).reverse().map((e) => <span class={e.ok ? "ok" : "bad"} title={`${dateTime(e.ts)} · ${EVENT_LABEL[e.type] ?? e.type}`} />)}
          </div>
          <ul class="events">
            {events.map((e) => {
              const key = `${e.ts}-${e.seq}`;
              return (
                <li class={`event ${e.ok === false ? "bad" : e.ok ? "ok" : ""}`}>
                  <button type="button" class="event-row" aria-expanded={open === key} onClick={() => setOpen(open === key ? null : key)} disabled={!e.detail}>
                    <span class="event-dot" aria-hidden="true" />
                    <span class="event-type">{EVENT_LABEL[e.type] ?? e.type}</span>
                    <span class="muted small">
                      {e.statusCode !== null ? `HTTP ${e.statusCode}` : ""}{e.exitCode !== null && (e.exitCode !== 0 || e.type !== "ping") ? `exit ${e.exitCode}` : ""}{e.durationMs !== null ? ` · ${ms(e.durationMs)}` : ""}
                    </span>
                    <time class="muted small" title={dateTime(e.ts)}>{dateTime(e.ts)}</time>
                  </button>
                  {open === key && e.detail ? <pre class="event-detail">{e.detail}</pre> : null}
                </li>
              );
            })}
          </ul>
          {cursor ? <Button variant="ghost" busy={loadingMore} onClick={more} class="wide">Load older</Button> : null}
        </>
      )}
    </Card>
  );
}

function IncidentsCard({ id }: { id: string }) {
  const inc = useAsync(() => api.get<Incident[]>(`/monitors/${id}/incidents`), [id], 30_000);
  const list = inc.data ?? [];
  return (
    <Card title="Incidents">
      {inc.error ? <ErrorBox error={inc.error} /> : list.length === 0 ? <p class="muted">No incidents. 🎉</p> : (
        <ul class="list">
          {list.slice(0, 10).map((i) => (
            <li class="row between">
              <span><span class={i.endedAt ? "muted" : "text-danger strong"}>{i.endedAt ? "Resolved" : "Ongoing"}</span> · {i.reason}</span>
              <span class="muted small" title={dateTime(i.startedAt)}>{dateTime(i.startedAt)}{i.endedAt ? ` · ${duration((i.endedAt - i.startedAt) / 1000)}` : ""}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function AlertsCard({ id }: { id: string }) {
  const al = useAsync(() => api.get<AlertItem[]>(`/monitors/${id}/alerts`), [id], 30_000);
  const list = al.data ?? [];
  if (!list.length) return null;
  return (
    <Card title="Recent alerts">
      <ul class="list">
        {list.slice(0, 8).map((a) => (
          <li class="row between">
            <span>{ALERT_LABEL[a.kind] ?? a.kind} → {a.channel.name}</span>
            <span class={`small ${a.state === "failed" ? "text-danger" : a.state === "pending" ? "text-warn" : "muted"}`} title={a.lastError ?? undefined}>{a.state}{a.attempts > 1 ? ` (${a.attempts} tries)` : ""} · {dateTime(a.createdAt)}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
