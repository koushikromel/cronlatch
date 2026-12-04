import { describe, expect, it } from "vitest";
import { ago, duration, ms, splitPeriod } from "../src/format";
import { emptyForm, formFromMonitor, payloadFromForm, validateForm } from "../src/monitor-model";
import { filterMonitors } from "../src/pages/monitors";
import { match } from "../src/router";
import { snippet } from "../src/snippets";
import type { Channel, Monitor } from "../src/types";

const chan = (id: string, isDefault: boolean, enabled = true): Channel => ({ id, kind: "slack", name: id, isDefault, enabled, createdAt: 0, config: {} });

function monitor(over: Partial<Monitor> = {}): Monitor {
  return {
    id: "mon_1", kind: "job", name: "Nightly", description: "", tags: ["prod"], slug: "s", badgeId: "b",
    schedule: { kind: "cron", cron: "30 2 * * *", tz: "Asia/Kolkata" }, scheduleText: "", graceSec: 600,
    status: "up", suspendedReason: null, lastPingAt: null, lastStartAt: null, lastDurationMs: null, lastResult: null,
    nextDueAt: null, consecutiveFailures: 0, openIncidentId: null, retryAt: null,
    job: { url: "https://api.example.com/x", method: "POST", headers: { "content-type": "application/json" }, secretHeaders: { authorization: "••••••••" }, body: "{}", timeoutMs: 15000, retries: 3, retryBackoffSec: 60, assertions: [{ type: "status", in: [200] }], sign: true },
    heartbeat: null, alert: { failureThreshold: 2, notifyRecovery: false, remindEveryMin: 60 }, channelIds: ["c1"],
    usage: { period: "2026-12", pings: 0, runs: 0 }, createdAt: 0, updatedAt: 0, pingUrl: null, badgeUrl: "",
    ...over,
  };
}

describe("format", () => {
  it("formats durations", () => {
    expect(duration(90)).toBe("1m 30s");
    expect(duration(86400)).toBe("1d");
    expect(duration(90061)).toBe("1d 1h");
    expect(duration(0.25)).toBe("250ms");
    expect(ms(950)).toBe("950 ms");
    expect(ms(1500)).toBe("1.50 s");
    expect(ms(null)).toBe("—");
  });
  it("formats relative times", () => {
    expect(ago(null)).toBe("never");
    expect(ago(1000, 1000)).toBe("just now");
    expect(ago(0, 120_000)).toBe("2m ago");
    expect(ago(180_000, 0)).toBe("in 3m");
  });
  it("splits periods into the largest whole unit", () => {
    expect(splitPeriod(172800)).toEqual({ value: 2, unit: 86400 });
    expect(splitPeriod(7200)).toEqual({ value: 2, unit: 3600 });
    expect(splitPeriod(900)).toEqual({ value: 15, unit: 60 });
  });
});

describe("monitor form model", () => {
  it("round-trips a job monitor without changing it", () => {
    const m = monitor();
    const p = payloadFromForm(formFromMonitor(m), false);
    expect(p).toEqual({
      name: "Nightly", description: "", tags: ["prod"],
      schedule: { kind: "cron", cron: "30 2 * * *", tz: "Asia/Kolkata" }, graceSec: 600,
      alert: { failureThreshold: 2, notifyRecovery: false, remindEveryMin: 60 }, channelIds: ["c1"],
      job: { url: "https://api.example.com/x", method: "POST", headers: { "content-type": "application/json" }, secretHeaders: { authorization: "••••••••" }, body: "{}", timeoutMs: 15000, retries: 3, retryBackoffSec: 60, assertions: [{ type: "status", in: [200] }], sign: true },
    });
    expect(p).not.toHaveProperty("kind");
  });
  it("round-trips a heartbeat with a period schedule and max runtime", () => {
    const m = monitor({ kind: "heartbeat", job: null, heartbeat: { maxRuntimeSec: 1800 }, schedule: { kind: "period", periodSec: 3600 }, graceSec: 300 });
    const p = payloadFromForm(formFromMonitor(m), false);
    expect(p.schedule).toEqual({ kind: "period", periodSec: 3600 });
    expect(p.graceSec).toBe(300);
    expect(p.heartbeat).toEqual({ maxRuntimeSec: 1800 });
    expect(p).not.toHaveProperty("job");
  });
  it("new forms preselect enabled default channels and include the kind", () => {
    const f = emptyForm("heartbeat", [chan("a", true), chan("b", false), chan("c", true, false)], "UTC");
    expect(f.channelIds).toEqual(["a"]);
    f.name = "Backup";
    const p = payloadFromForm(f, true);
    expect(p.kind).toBe("heartbeat");
    expect(p.schedule).toEqual({ kind: "period", periodSec: 86400 });
    expect(p.graceSec).toBe(3600);
  });
  it("drops empty header rows, trims tags and omits a body for GET", () => {
    const f = emptyForm("job", [], "UTC");
    Object.assign(f, { name: " x ", url: "https://a.example", method: "GET", body: "ignored", tags: " a, b  c,", headers: [["", "v"], [" X-Key ", "1"]] });
    const p = payloadFromForm(f, true) as { name: string; tags: string[]; job: Record<string, unknown> };
    expect(p.name).toBe("x");
    expect(p.tags).toEqual(["a", "b", "c"]);
    expect(p.job.headers).toEqual({ "X-Key": "1" });
    expect(p.job).not.toHaveProperty("body");
  });
  it("validates obvious mistakes before calling the server", () => {
    const f = emptyForm("job", [], "UTC");
    Object.assign(f, { url: "not a url", cron: "* * *" });
    expect(validateForm(f)).toEqual({ name: "Give it a name.", "schedule.cron": "Use 5 fields: minute hour day month weekday.", "job.url": "Enter a full http(s) URL." });
    Object.assign(f, { name: "ok", url: "https://ok.example", cron: "@daily" });
    expect(validateForm(f)).toEqual({});
  });
});

describe("monitor list filtering", () => {
  const list = [
    monitor({ id: "1", name: "B up", status: "up", tags: ["prod"] }),
    monitor({ id: "2", name: "A down", status: "down", tags: [] }),
    monitor({ id: "3", name: "C late", status: "late", kind: "heartbeat", job: null, tags: ["batch"] }),
  ];
  it("sorts problems first", () => {
    expect(filterMonitors(list, { q: "", status: "all", kind: "", tag: "" }).map((m) => m.id)).toEqual(["2", "3", "1"]);
  });
  it("filters by status, kind, tag and search", () => {
    expect(filterMonitors(list, { q: "", status: "up", kind: "", tag: "" }).map((m) => m.id)).toEqual(["1"]);
    expect(filterMonitors(list, { q: "", status: "all", kind: "heartbeat", tag: "" }).map((m) => m.id)).toEqual(["3"]);
    expect(filterMonitors(list, { q: "", status: "all", kind: "", tag: "prod" }).map((m) => m.id)).toEqual(["1"]);
    expect(filterMonitors(list, { q: "BATCH", status: "all", kind: "", tag: "" }).map((m) => m.id)).toEqual(["3"]);
    expect(filterMonitors(list, { q: "api.example", status: "all", kind: "", tag: "" }).map((m) => m.id)).toEqual(["2", "1"]);
  });
});

describe("router and snippets", () => {
  it("matches path patterns", () => {
    expect(match("/monitors/:id", "/monitors/mon_1")).toEqual({ id: "mon_1" });
    expect(match("/monitors/:id", "/monitors/mon_1/")).toEqual({ id: "mon_1" });
    expect(match("/monitors/:id/edit", "/monitors/mon_1")).toBeNull();
    expect(match("/monitors/:id", "/channels/x")).toBeNull();
  });
  it("embeds the ping URL and schedule in every snippet", () => {
    const url = "https://cron.example.com/ping/abc";
    for (const k of ["curl", "crontab", "wrap", "python", "node", "github"] as const) expect(snippet(k, url, "5 4 * * *")).toContain(url);
    expect(snippet("crontab", url, "5 4 * * *")).toMatch(/^5 4 \* \* \* /);
  });
});
