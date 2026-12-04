// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "preact/hooks";
import { api, qs } from "../api";
import { Empty, ErrorBox, Loading, PageHead } from "../components";
import { ago, dateTime, duration } from "../format";
import { useAsync, useNow } from "../state";
import type { AlertItem, Incident } from "../types";

export const ALERT_LABEL: Record<string, string> = { down: "Down", up: "Recovered", reminder: "Still down", test: "Test" };

export function AlertsPage() {
  const now = useNow();
  const [state, setState] = useState<"" | "sent" | "failed" | "pending">("");
  const alerts = useAsync(() => api.get<AlertItem[]>(`/alerts${qs({ limit: 200 })}`), [], 30_000);
  const incidents = useAsync(() => api.get<Incident[]>(`/incidents${qs({ open: true })}`), [], 30_000);
  const list = (alerts.data ?? []).filter((a) => !state || a.state === state);
  return (
    <>
      <PageHead title="Alert log" subtitle="Every alert cronlatch sent or tried to send. Failed deliveries are retried for about 45 minutes." />
      {incidents.data?.length ? (
        <div class="callout callout-danger">
          <strong>{incidents.data.length} open incident{incidents.data.length === 1 ? "" : "s"}</strong>
          <span>{incidents.data.map((i) => <a href={`/monitors/${i.monitorId}`} class="tag">{i.monitorName ?? i.monitorId} · {duration((now - i.startedAt) / 1000)}</a>)}</span>
        </div>
      ) : null}
      <div class="toolbar">
        <div class="chips" role="group" aria-label="Filter by delivery state">
          {(["", "sent", "pending", "failed"] as const).map((s) => <button type="button" class={`chip ${state === s ? "active" : ""}`} aria-pressed={state === s} onClick={() => setState(s)}>{s || "All"}</button>)}
        </div>
      </div>
      <ErrorBox error={alerts.error} onRetry={alerts.reload} />
      {alerts.loading && !alerts.data ? <Loading /> : list.length === 0 ? <Empty title="No alerts">{state ? "Nothing in this state." : "When a monitor goes down or recovers, the alerts show up here."}</Empty> : (
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>When</th><th>Event</th><th>Monitor</th><th>Channel</th><th>Delivery</th></tr></thead>
            <tbody>
              {list.map((a) => (
                <tr>
                  <td title={dateTime(a.createdAt)}>{ago(a.createdAt, now)}</td>
                  <td><span class={`tag ${a.kind === "down" || a.kind === "reminder" ? "tag-down" : a.kind === "up" ? "tag-up" : ""}`}>{ALERT_LABEL[a.kind] ?? a.kind}</span>{a.reason ? <div class="small muted truncate" title={a.reason}>{a.reason}</div> : null}</td>
                  <td>{a.monitor ? <a href={`/monitors/${a.monitor.id}`}>{a.monitor.name}</a> : "—"}</td>
                  <td>{a.channel.name} <span class="muted small">{a.channel.kind}</span></td>
                  <td>
                    <span class={a.state === "failed" ? "text-danger" : a.state === "pending" ? "text-warn" : "text-ok"}>{a.state}</span>
                    {a.attempts > 1 ? <span class="muted small"> · {a.attempts} attempts</span> : null}
                    {a.state === "pending" && a.nextAt ? <span class="muted small"> · retry {ago(a.nextAt, now)}</span> : null}
                    {a.lastError ? <div class="small text-danger truncate" title={a.lastError}>{a.lastError}</div> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
