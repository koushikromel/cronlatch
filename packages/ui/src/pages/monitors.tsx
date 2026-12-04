// SPDX-License-Identifier: AGPL-3.0-or-later
import { useMemo, useState } from "preact/hooks";
import { api } from "../api";
import { Empty, ErrorBox, Loading, PageHead, StatusPill } from "../components";
import { ago, STATUS_LABEL, STATUS_RANK } from "../format";
import { navigate, useLocation } from "../router";
import { useApp, useAsync, useNow } from "../state";
import type { Monitor, Status } from "../types";

const FILTERS: (Status | "all")[] = ["all", "down", "late", "running", "up", "new", "paused", "suspended"];

export function filterMonitors(list: Monitor[], f: { q: string; status: Status | "all"; kind: string; tag: string }): Monitor[] {
  const q = f.q.trim().toLowerCase();
  return list
    .filter((m) => f.status === "all" || m.status === f.status)
    .filter((m) => !f.kind || m.kind === f.kind)
    .filter((m) => !f.tag || m.tags.includes(f.tag))
    .filter((m) => !q || m.name.toLowerCase().includes(q) || m.description.toLowerCase().includes(q) || m.tags.some((t) => t.toLowerCase().includes(q)) || (m.job?.url ?? "").toLowerCase().includes(q))
    .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.name.localeCompare(b.name));
}

export function MonitorsPage() {
  const { can } = useApp();
  const { query } = useLocation();
  const now = useNow();
  const list = useAsync(() => api.get<Monitor[]>("/monitors"), [], 15_000);
  const [q, setQ] = useState(query.get("q") ?? "");
  const status = (query.get("status") as Status | "all" | null) ?? "all";
  const kind = query.get("kind") ?? "";
  const tag = query.get("tag") ?? "";
  const setParam = (k: string, v: string) => {
    const p = new URLSearchParams(location.search);
    if (v && v !== "all") p.set(k, v); else p.delete(k);
    const s = p.toString();
    navigate(`/${s ? `?${s}` : ""}`, { replace: true });
  };

  const all = list.data ?? [];
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: all.length };
    for (const m of all) c[m.status] = (c[m.status] ?? 0) + 1;
    return c;
  }, [all]);
  const tags = useMemo(() => [...new Set(all.flatMap((m) => m.tags))].sort(), [all]);
  const shown = useMemo(() => filterMonitors(all, { q, status, kind, tag }), [all, q, status, kind, tag]);

  if (list.loading && !list.data) return <Loading />;
  if (list.error && !list.data) return <ErrorBox error={list.error} onRetry={list.reload} />;

  const problems = (counts.down ?? 0) + (counts.late ?? 0);
  return (
    <>
      <PageHead
        title="Monitors"
        subtitle={all.length ? (problems ? <span class="text-danger">{problems} need attention</span> : "All systems normal") : undefined}
        actions={can("write") && all.length ? <a class="btn btn-primary" href="/monitors/new">New monitor</a> : null}
      />
      {list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : null}
      {all.length === 0 ? (
        <Onboarding canWrite={can("write")} />
      ) : (
        <>
          <div class="toolbar">
            <div class="chips" role="group" aria-label="Filter by status">
              {FILTERS.filter((s) => s === "all" || counts[s]).map((s) => (
                <button type="button" class={`chip ${status === s ? "active" : ""} ${s !== "all" ? `chip-${s}` : ""}`} aria-pressed={status === s} onClick={() => setParam("status", s)}>
                  {s === "all" ? "All" : STATUS_LABEL[s]} <span class="count">{counts[s] ?? 0}</span>
                </button>
              ))}
            </div>
            <div class="row gap-s wrap">
              <input type="search" class="search" placeholder="Search name, tag, URL…" aria-label="Search monitors" value={q} onInput={(e) => setQ(e.currentTarget.value)} />
              <select aria-label="Kind" value={kind} onChange={(e) => setParam("kind", e.currentTarget.value)}>
                <option value="">All kinds</option><option value="heartbeat">Heartbeats</option><option value="job">Scheduled jobs</option>
              </select>
              {tags.length ? (
                <select aria-label="Tag" value={tag} onChange={(e) => setParam("tag", e.currentTarget.value)}>
                  <option value="">All tags</option>{tags.map((t) => <option value={t}>{t}</option>)}
                </select>
              ) : null}
            </div>
          </div>
          {shown.length === 0 ? <Empty title="No monitors match">Try clearing the filters.</Empty> : (
            <div class="table-wrap">
              <table class="table monitors">
                <thead><tr><th>Status</th><th>Name</th><th>Schedule</th><th>Last signal</th><th>Next due</th></tr></thead>
                <tbody>
                  {shown.map((m) => (
                    <tr class="clickable" onClick={(e) => { if (!(e.target as Element).closest("a")) navigate(`/monitors/${m.id}`); }}>
                      <td><StatusPill status={m.status} title={m.suspendedReason ?? undefined} /></td>
                      <td>
                        <a href={`/monitors/${m.id}`} class="strong">{m.name}</a>
                        <div class="row gap-xs wrap meta-line">
                          <span class="tag tag-kind">{m.kind === "job" ? "Job" : "Heartbeat"}</span>
                          {m.tags.map((t) => <span class="tag">{t}</span>)}
                        </div>
                      </td>
                      <td class="muted">{m.scheduleText}</td>
                      <td>{ago(m.lastPingAt, now)}{m.lastResult && m.status === "down" ? <div class="small text-danger truncate" title={m.lastResult}>{m.lastResult}</div> : null}</td>
                      <td class="muted">{m.status === "paused" || m.status === "suspended" ? "—" : ago(m.nextDueAt, now)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </>
  );
}

function Onboarding({ canWrite }: { canWrite: boolean }) {
  return (
    <div class="onboarding">
      <h2>Create your first monitor</h2>
      <p class="muted">Two ways to keep scheduled work honest. Pick one; you can add more later.</p>
      <div class="choice-grid">
        <a class="choice" href={canWrite ? "/monitors/new?kind=heartbeat" : "#"}>
          <h3>Heartbeat</h3>
          <p>Your cron job, script or worker pings a URL when it runs. If the ping doesn't arrive on time, you get alerted.</p>
          <code class="small">curl -fsS https://…/ping/&lt;key&gt;</code>
        </a>
        <a class="choice" href={canWrite ? "/monitors/new?kind=job" : "#"}>
          <h3>Scheduled job</h3>
          <p>cronlatch calls your HTTP endpoint on a cron schedule, with retries, signed requests and response checks.</p>
          <code class="small">POST https://api.example.com/tasks/nightly</code>
        </a>
      </div>
    </div>
  );
}
