// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "preact/hooks";
import { api } from "../api";
import { Button, Card, Empty, ErrorBox, Field, Loading, PageHead, useConfirm } from "../components";
import { dateTime, duration, fromLocalInput, toLocalInput } from "../format";
import { useApp, useAsync, useNow } from "../state";
import type { Maintenance, Monitor } from "../types";

export function MaintenancePage() {
  const { can, toast } = useApp();
  const now = useNow();
  const list = useAsync(() => api.get<Maintenance[]>("/maintenance"), []);
  const monitors = useAsync(() => api.get<Monitor[]>("/monitors"), []);
  const [monitorId, setMonitorId] = useState("");
  const [start, setStart] = useState(() => toLocalInput(Date.now()));
  const [end, setEnd] = useState(() => toLocalInput(Date.now() + 3_600_000));
  const [reason, setReason] = useState("");
  const [error, setError] = useState<Error | null>(null);
  const [saving, setSaving] = useState(false);
  const confirm = useConfirm();
  const names = new Map((monitors.data ?? []).map((m) => [m.id, m.name]));

  const create = async (e: Event) => {
    e.preventDefault();
    setSaving(true); setError(null);
    try {
      await api.post("/maintenance", { monitorId: monitorId || null, startsAt: fromLocalInput(start), endsAt: fromLocalInput(end), reason: reason.trim() });
      toast("Maintenance window scheduled"); setReason(""); await list.reload();
    } catch (err) { setError(err as Error); } finally { setSaving(false); }
  };
  const quick = (mins: number) => { setStart(toLocalInput(Date.now())); setEnd(toLocalInput(Date.now() + mins * 60_000)); };

  return (
    <>
      <PageHead title="Maintenance" subtitle="During a window, monitors keep recording but no down alerts are sent." />
      <div class="grid-2">
        {can("write") ? (
          <Card title="Schedule a window">
            <form onSubmit={create} class="stack">
              <Field label="Applies to" id="mmon">
                <select id="mmon" value={monitorId} onChange={(e) => setMonitorId(e.currentTarget.value)}>
                  <option value="">All monitors</option>
                  {(monitors.data ?? []).map((m) => <option value={m.id}>{m.name}</option>)}
                </select>
              </Field>
              <div class="chips small">{[[30, "30 min"], [60, "1 hour"], [240, "4 hours"], [1440, "1 day"]].map(([m, l]) => <button type="button" class="chip" onClick={() => quick(m as number)}>Now + {l}</button>)}</div>
              <div class="row gap-m wrap">
                <Field label="Starts" id="mstart"><input id="mstart" type="datetime-local" value={start} onInput={(e) => setStart(e.currentTarget.value)} /></Field>
                <Field label="Ends" id="mend"><input id="mend" type="datetime-local" value={end} onInput={(e) => setEnd(e.currentTarget.value)} /></Field>
              </div>
              <Field label="Reason" id="mreason" hint="Optional, for your team."><input id="mreason" value={reason} maxLength={200} placeholder="Database migration" onInput={(e) => setReason(e.currentTarget.value)} /></Field>
              <ErrorBox error={error} />
              <Button type="submit" variant="primary" busy={saving}>Schedule</Button>
            </form>
          </Card>
        ) : null}
        <Card title="Windows">
          {list.loading && !list.data ? <Loading /> : (list.data ?? []).length === 0 ? <Empty title="No maintenance windows" /> : (
            <ul class="list">
              {(list.data ?? []).map((w) => {
                const active = w.startsAt <= now && now < w.endsAt;
                const past = w.endsAt <= now;
                return (
                  <li class={`row between ${past ? "muted" : ""}`}>
                    <div>
                      <div><span class={`tag ${active ? "tag-up" : ""}`}>{active ? "Active" : past ? "Ended" : "Upcoming"}</span> {w.monitorId ? names.get(w.monitorId) ?? w.monitorId : "All monitors"}{w.reason ? ` · ${w.reason}` : ""}</div>
                      <div class="small muted">{dateTime(w.startsAt)} → {dateTime(w.endsAt)} ({duration((w.endsAt - w.startsAt) / 1000)})</div>
                    </div>
                    {can("write") ? <Button variant="ghost" class="text-danger" onClick={async () => {
                      if (await confirm.ask(active ? "End this window now?" : "Delete this window?", <p>Alerts resume immediately for the affected monitors.</p>, active ? "End now" : "Delete")) {
                        try { await api.del(`/maintenance/${w.id}`); await list.reload(); } catch (e) { toast((e as Error).message, "error"); }
                      }
                    }}>{active ? "End" : "Delete"}</Button> : null}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>
      {confirm.el}
    </>
  );
}
