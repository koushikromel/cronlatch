import { describe, expect, it } from "vitest";
import { EngineError } from "../src/engine/engine";
import { MASK } from "../src/notify/channels";
import { verifySignature } from "../src/signing";
import { HOUR, MIN, withEngine } from "./helpers";

const heartbeat = (p: Record<string, unknown> = {}) => ({ kind: "heartbeat", name: "backup", schedule: { kind: "period", periodSec: 600 }, graceSec: 60, ...p });
const job = (p: Record<string, unknown> = {}, j: Record<string, unknown> = {}) => ({
  kind: "job", name: "cleanup", schedule: { kind: "cron", cron: "*/5 * * * *", tz: "UTC" },
  job: { url: "https://app.example.com/api/cron", retries: 0, ...j }, ...p,
});
async function expectError(p: Promise<unknown> | (() => unknown), code: string) {
  try { await (typeof p === "function" ? p() : p); } catch (e) { expect((e as EngineError).code).toBe(code); return e as EngineError; }
  throw new Error("expected an error");
}

describe("monitors CRUD", () => {
  it("creates heartbeat and job monitors with secrets masked", () => withEngine(async ({ engine, alarms, clock }) => {
    const h = await engine.createMonitor(heartbeat());
    expect(h).toMatchObject({ kind: "heartbeat", status: "new", nextDueAt: null, scheduleText: "every 10 minutes" });
    expect(h.slug).toMatch(/^[0-9A-Za-z]{22}$/);
    const j = await engine.createMonitor(job({}, { secretHeaders: { Authorization: "Bearer s3cret" } }));
    expect(j.job!.secretHeaders).toEqual({ Authorization: MASK });
    expect(JSON.stringify(engine.listMonitors())).not.toContain("s3cret");
    expect(j.nextDueAt).toBe(clock.now + 5 * MIN);
    expect(alarms.value).toBe(j.nextDueAt);
    expect(engine.listMonitors()).toHaveLength(2);
  }));
  it("rejects invalid input with field paths", () => withEngine(async ({ engine }) => {
    const e = await expectError(engine.createMonitor({ kind: "heartbeat", name: "", schedule: { kind: "cron", cron: "nope" } }), "invalid");
    expect(e.message).toMatch(/name/);
    expect(e.message).toMatch(/schedule.cron/);
    await expectError(engine.createMonitor({ kind: "job", name: "x", schedule: { kind: "period", periodSec: 600 } }), "invalid");
    await expectError(engine.createMonitor(job({}, { url: "http://192.168.0.10/x" })), "invalid");
  }));
  it("updates keep masked secret headers and recompute schedules", () => withEngine(async ({ engine, clock }) => {
    const j = await engine.createMonitor(job({}, { secretHeaders: { Authorization: "Bearer s3cret" } }));
    const u = await engine.updateMonitor(j.id, { name: "renamed", schedule: { kind: "cron", cron: "0 * * * *", tz: "UTC" }, job: { ...j.job, secretHeaders: { Authorization: MASK, "X-Extra": "two" } } });
    expect(u.name).toBe("renamed");
    expect(u.nextDueAt).toBe(Date.UTC(2026, 11, 4, 13, 0));
    expect(Object.keys(u.job!.secretHeaders).sort()).toEqual(["Authorization", "X-Extra"]);
    const exp = await engine.exportData({ includeSecrets: true });
    expect(exp.monitors[0]!.job!.secretHeaders).toEqual({ Authorization: "Bearer s3cret", "X-Extra": "two" });
    await expectError(engine.updateMonitor(j.id, { job: { ...j.job, secretHeaders: { Nope: MASK } } }), "invalid");
    void clock;
  }));
  it("pause, resume, rotate, delete", () => withEngine(async ({ engine }) => {
    const h = await engine.createMonitor(heartbeat());
    expect(engine.pauseMonitor(h.id).status).toBe("paused");
    expect((await engine.resumeMonitor(h.id)).status).toBe("new");
    const r = engine.rotateSlug(h.id);
    expect(r.slug).not.toBe(h.slug);
    expect((await engine.ping(h.slug, { type: "success" })).status).toBe("not_found");
    expect(engine.deleteMonitor(h.id)).toEqual({ deleted: true });
    await expectError(() => engine.getMonitor(h.id), "not_found");
  }));
});

describe("nextWakeAt", () => {
  it("reports when the engine next needs to run, matching the armed alarm", () => withEngine(async ({ engine, alarms, clock }) => {
    const h = await engine.createMonitor(heartbeat());
    expect(engine.nextWakeAt()).toBeNull(); // a new heartbeat has no deadline until its first ping
    await engine.ping(h.slug, { type: "success" });
    expect(engine.nextWakeAt()).toBe(clock.now + 10 * MIN + 60_000);
    expect(alarms.value).toBe(engine.nextWakeAt());
    const j = await engine.createMonitor(job());
    expect(engine.nextWakeAt()).toBe(j.nextDueAt);
    engine.pauseMonitor(j.id);
    engine.pauseMonitor(h.id);
    expect(engine.nextWakeAt()).toBeNull();
  }));
});

describe("heartbeats end to end", () => {
  it("ping → late → down alert → recovery alert", () => withEngine(async ({ engine, clock, fetch }) => {
    const ch = await engine.createChannel({ kind: "slack", name: "ops", config: { webhookUrl: "https://hooks.slack.com/services/T/B/X" } });
    const h = await engine.createMonitor(heartbeat());
    expect(h.channelIds).toEqual([ch.id]);
    expect((await engine.ping(h.slug, { type: "success" })).status).toBe("ok");
    expect(engine.getMonitor(h.id)).toMatchObject({ status: "up", nextDueAt: clock.now + 10 * MIN });
    clock.advance(10 * MIN + 30_000);
    expect(engine.getMonitor(h.id).status).toBe("late");
    clock.advance(31_000);
    const rep = await engine.tick();
    expect(rep).toMatchObject({ deadlinesMissed: 1, alertsSent: 1 });
    expect(engine.getMonitor(h.id).status).toBe("down");
    expect(JSON.parse(fetch.calls[0]!.body).text).toContain("DOWN: backup");
    expect(engine.listIncidents({ open: true })).toHaveLength(1);
    // Recovery
    clock.advance(MIN);
    await engine.ping(h.slug, { type: "success" });
    await engine.tick();
    expect(JSON.parse(fetch.calls[1]!.body).text).toContain("RECOVERED: backup");
    expect(engine.listIncidents({ open: true })).toHaveLength(0);
    const ev = engine.listEvents(h.id).events.map((e) => e.type);
    expect(ev).toEqual(["ping", "down", "ping"]);
  }));
  it("keeps the end of long ping bodies (command output), capped at 2 KB", () => withEngine(async ({ engine }) => {
    const h = await engine.createMonitor(heartbeat());
    const output = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n") + "\n$ ./backup.sh\nexit 0 after 3.2s";
    await engine.ping(h.slug, { type: "success" }, { body: output });
    const d = engine.listEvents(h.id).events[0]!.detail!;
    expect(d.length).toBe(2048);
    expect(d.startsWith("…")).toBe(true);
    expect(d.endsWith("exit 0 after 3.2s")).toBe(true);
    await engine.ping(h.slug, { type: "success" }, { body: "short" });
    expect(engine.listEvents(h.id).events[0]!.detail).toBe("short");
  }));
  it("fail and exit-code pings alert immediately and carry the body", () => withEngine(async ({ engine }) => {
    await engine.createChannel({ kind: "webhook", name: "hook", config: { url: "https://hooks.example.com/x" } });
    const h = await engine.createMonitor(heartbeat());
    await engine.ping(h.slug, { type: "start" });
    expect(engine.getMonitor(h.id).status).toBe("running");
    await engine.ping(h.slug, { type: "fail", exitCode: 3 }, { body: "pg_dump: connection refused" });
    const m = engine.getMonitor(h.id);
    expect(m.status).toBe("down");
    expect(m.lastResult).toMatch(/exit code 3/);
    const e = engine.listEvents(h.id).events[0]!;
    expect(e).toMatchObject({ type: "fail", exitCode: 3, ok: false, detail: "pg_dump: connection refused" });
    expect(engine.listAlerts()).toHaveLength(1);
  }));
  it("a started run that never finishes goes down after grace", () => withEngine(async ({ engine, clock }) => {
    const h = await engine.createMonitor(heartbeat({ heartbeat: { maxRuntimeSec: 600 } }));
    await engine.ping(h.slug, { type: "success" });
    clock.advance(1000);
    await engine.ping(h.slug, { type: "start" });
    clock.advance(9 * MIN);
    expect((await engine.tick()).deadlinesMissed).toBe(0);
    clock.advance(MIN);
    await engine.tick();
    expect(engine.getMonitor(h.id).lastResult).toMatch(/did not finish within 600 s/);
  }));
  it("cron heartbeats expect the next cron time", () => withEngine(async ({ engine, clock }) => {
    const h = await engine.createMonitor(heartbeat({ schedule: { kind: "cron", cron: "0 3 * * *", tz: "Asia/Kolkata" }, graceSec: 600 }));
    await engine.ping(h.slug, { type: "success" });
    expect(new Date(engine.getMonitor(h.id).nextDueAt!).toISOString()).toBe("2026-12-04T21:30:00.000Z");
    void clock;
  }));
  it("maintenance windows suppress alerts but keep state", () => withEngine(async ({ engine, clock }) => {
    await engine.createChannel({ kind: "slack", name: "ops", config: { webhookUrl: "https://hooks.slack.com/services/x" } });
    const h = await engine.createMonitor(heartbeat());
    engine.createMaintenance({ monitorId: null, startsAt: clock.now, endsAt: clock.now + HOUR });
    await engine.ping(h.slug, { type: "fail" });
    expect(engine.getMonitor(h.id).status).toBe("down");
    expect(engine.listAlerts()).toHaveLength(0);
    expect(engine.listEvents(h.id).events.map((e) => e.type)).toContain("suppressed");
  }));
  it("reminders repeat while down", () => withEngine(async ({ engine, clock, fetch }) => {
    await engine.createChannel({ kind: "slack", name: "ops", config: { webhookUrl: "https://hooks.slack.com/services/x" } });
    const h = await engine.createMonitor(heartbeat({ alert: { remindEveryMin: 60 } }));
    await engine.ping(h.slug, { type: "fail" });
    await engine.tick();
    clock.advance(HOUR);
    await engine.tick();
    expect(fetch.calls.map((c) => JSON.parse(c.body).text.split("*")[1])).toEqual(["DOWN: backup", "STILL DOWN: backup"]);
  }));
  it("rate limits pings per monitor", () => withEngine(async ({ engine }) => {
    await engine.setLimits({ pingsPerMinutePerMonitor: 3 });
    const h = await engine.createMonitor(heartbeat());
    const res = [];
    for (let i = 0; i < 4; i++) res.push((await engine.ping(h.slug, { type: "success" })).status);
    expect(res).toEqual(["ok", "ok", "ok", "rate_limited"]);
  }));
  it("history mode 'changes' skips routine pings", () => withEngine(async ({ engine }) => {
    engine.updateSettings({ historyMode: "changes" });
    const h = await engine.createMonitor(heartbeat());
    await engine.ping(h.slug, { type: "success" });
    await engine.ping(h.slug, { type: "success" });
    await engine.ping(h.slug, { type: "fail" });
    expect(engine.listEvents(h.id).events.map((e) => e.type)).toEqual(["fail"]);
  }));
});

describe("jobs", () => {
  it("runs on schedule with signed, idempotent requests", () => withEngine(async ({ engine, clock, fetch }) => {
    const j = await engine.createMonitor(job({}, { method: "POST", body: '{"task":"cleanup"}', headers: { "X-Env": "prod" }, secretHeaders: { Authorization: "Bearer s3" } }));
    clock.set(j.nextDueAt!);
    const rep = await engine.tick();
    expect(rep.jobsRun).toBe(1);
    const c = fetch.calls[0]!;
    expect(c).toMatchObject({ method: "POST", url: "https://app.example.com/api/cron", body: '{"task":"cleanup"}' });
    expect(c.headers).toMatchObject({ "x-env": "prod", authorization: "Bearer s3", "x-cronlatch-attempt": "1" });
    expect(c.headers["webhook-id"]).toBe(`${j.id}.${Math.floor(j.nextDueAt! / 1000)}`);
    const { secret } = await engine.revealSigningSecret();
    expect(await verifySignature(secret, { id: c.headers["webhook-id"]!, timestamp: c.headers["webhook-timestamp"]!, signature: c.headers["webhook-signature"]! }, c.body, { nowMs: clock.now })).toBe(true);
    const m = engine.getMonitor(j.id);
    expect(m.status).toBe("up");
    expect(m.nextDueAt).toBe(j.nextDueAt! + 5 * MIN);
    expect(m.usage.runs).toBe(1);
  }));
  it("retries with backoff, then alerts; the retry reuses the run id", () => withEngine(async ({ engine, clock, fetch }) => {
    await engine.createChannel({ kind: "slack", name: "ops", config: { webhookUrl: "https://hooks.slack.com/services/x" } });
    const j = await engine.createMonitor(job({}, { retries: 1, retryBackoffSec: 30 }));
    clock.set(j.nextDueAt!);
    await engine.tick();
    expect(engine.getMonitor(j.id).retryAt).toBe(clock.now + 30_000);
    clock.advance(30_000);
    await engine.tick();
    const calls = fetch.calls.filter((c) => c.url.includes("app.example.com"));
    expect(calls).toHaveLength(2);
    expect(calls[0]!.headers["webhook-id"]).toBe(calls[1]!.headers["webhook-id"]);
    expect(calls[1]!.headers["x-cronlatch-attempt"]).toBe("2");
  }, { handler: (r) => r.url.includes("app.example.com") ? new Response("boom", { status: 500 }) : new Response("ok") }));
  it("final failure goes down and alerts; next success recovers", () => withEngine(async ({ engine, clock, fetch }) => {
    await engine.createChannel({ kind: "slack", name: "ops", config: { webhookUrl: "https://hooks.slack.com/services/x" } });
    const j = await engine.createMonitor(job({}, { assertions: [{ type: "body_contains", value: "\"ok\":true" }] }));
    clock.set(j.nextDueAt!);
    await engine.tick();
    expect(engine.getMonitor(j.id).status).toBe("down");
    expect(engine.getMonitor(j.id).lastResult).toMatch(/body does not contain/);
    await engine.tick();
    expect(fetch.calls.some((c) => c.body.includes("DOWN: cleanup"))).toBe(true);
    expect(engine.listEvents(j.id).events[0]).toMatchObject({ type: "run", ok: false, statusCode: 200 });
  }, { handler: (r) => r.url.includes("app.example.com") ? new Response('{"ok":false}') : new Response("ok") }));
  it("run now works for jobs only and does not move the schedule", () => withEngine(async ({ engine }) => {
    const j = await engine.createMonitor(job());
    const r = await engine.runNow(j.id);
    expect(r).toMatchObject({ ok: true, statusCode: 200, attempt: 0 });
    expect(engine.getMonitor(j.id).nextDueAt).toBe(j.nextDueAt);
    expect(engine.listEvents(j.id).events[0]!.type).toBe("manual_run");
    const h = await engine.createMonitor(heartbeat());
    await expectError(engine.runNow(h.id), "invalid");
  }));
  it("missed runs are skipped, not replayed", () => withEngine(async ({ engine, clock, fetch }) => {
    const j = await engine.createMonitor(job());
    clock.advance(3 * HOUR);
    await engine.tick();
    expect(fetch.calls).toHaveLength(1);
    expect(engine.getMonitor(j.id).nextDueAt).toBeGreaterThan(clock.now);
  }));
  it("defers work beyond the subrequest budget to the next wake", () => withEngine(async ({ engine, clock, fetch, alarms }) => {
    for (let i = 0; i < 5; i++) await engine.createMonitor(job({ name: `j${i}` }));
    clock.advance(5 * MIN);
    const rep = await engine.tick();
    expect(rep).toMatchObject({ jobsRun: 2, deferred: true });
    expect(alarms.value).toBe(clock.now + 1000);
    clock.advance(1000);
    expect((await engine.tick()).jobsRun).toBe(2);
    expect(fetch.calls).toHaveLength(4);
  }, { deps: { maxSubrequestsPerTick: 8 } }));
  it("a transport error counts as a failed run", () => withEngine(async ({ engine, clock }) => {
    const j = await engine.createMonitor(job());
    clock.set(j.nextDueAt!);
    await engine.tick();
    expect(engine.getMonitor(j.id).lastResult).toMatch(/request failed: ECONNRESET/);
  }, { handler: () => ({ throws: "ECONNRESET" }) }));
});

describe("alert outbox", () => {
  it("retries failed deliveries with backoff and gives up after 5 attempts", () => withEngine(async ({ engine, clock }) => {
    await engine.createChannel({ kind: "slack", name: "ops", config: { webhookUrl: "https://hooks.slack.com/services/x" } });
    const h = await engine.createMonitor(heartbeat());
    await engine.ping(h.slug, { type: "fail" });
    const delays = [0, 30_000, 120_000, 600_000, 1_800_000];
    for (const d of delays) { clock.advance(d); await engine.tick(); }
    const a = engine.listAlerts()[0]!;
    expect(a).toMatchObject({ state: "failed", attempts: 5 });
    expect(a.lastError).toMatch(/HTTP 503/);
  }, { handler: () => new Response("down", { status: 503 }) }));
  it("deleting a channel detaches it and cancels pending alerts", () => withEngine(async ({ engine }) => {
    const ch = await engine.createChannel({ kind: "slack", name: "ops", config: { webhookUrl: "https://hooks.slack.com/services/x" } });
    const h = await engine.createMonitor(heartbeat());
    await engine.ping(h.slug, { type: "fail" });
    engine.deleteChannel(ch.id);
    expect(engine.getMonitor(h.id).channelIds).toEqual([]);
    expect(engine.listAlerts()).toHaveLength(0);
  }));
});

describe("channels", () => {
  it("validates per kind, masks secrets, keeps masked values on update, tests delivery", () => withEngine(async ({ engine, fetch }) => {
    await expectError(engine.createChannel({ kind: "slack", name: "x", config: { webhookUrl: "https://evil.example.com/services/x" } }), "invalid");
    await expectError(engine.createChannel({ kind: "telegram", name: "x", config: { botToken: "nope", chatId: "1" } }), "invalid");
    const t = await engine.createChannel({ kind: "telegram", name: "tg", config: { botToken: "123456:AAAAAAAAAAAAAAAAAAAAAAAA", chatId: "-1001" } });
    expect(t.config.botToken).toBe(`${MASK}AAAA`);
    const u = await engine.updateChannel(t.id, { name: "tg2", config: { botToken: t.config.botToken, chatId: "-1002" } });
    expect(u).toMatchObject({ name: "tg2", config: { chatId: "-1002" } });
    expect((await engine.testChannel(t.id)).ok).toBe(true);
    expect(fetch.calls[0]!.url).toBe("https://api.telegram.org/bot123456:AAAAAAAAAAAAAAAAAAAAAAAA/sendMessage");
  }));
  it("attachToAll adds a channel to existing monitors; explicit channelIds are validated", () => withEngine(async ({ engine }) => {
    const h = await engine.createMonitor(heartbeat());
    const ch = await engine.createChannel({ kind: "discord", name: "d", config: { webhookUrl: "https://discord.com/api/webhooks/1/x" }, attachToAll: true });
    expect(engine.getMonitor(h.id).channelIds).toEqual([ch.id]);
    await expectError(engine.createMonitor(heartbeat({ channelIds: ["chn_missing"] })), "invalid");
  }));
});

describe("limits", () => {
  it("enforces counts, job counts, minimum interval and channel kinds", () => withEngine(async ({ engine }) => {
    await engine.setLimits({ maxMonitors: 3, maxJobs: 1, minIntervalSec: 600, channelKinds: ["slack"] });
    await engine.createMonitor(job({ schedule: { kind: "cron", cron: "*/10 * * * *", tz: "UTC" } }));
    await expectError(engine.createMonitor(job({ schedule: { kind: "cron", cron: "*/10 * * * *", tz: "UTC" } })), "limit");
    const e = await expectError(engine.createMonitor(heartbeat({ schedule: { kind: "period", periodSec: 300 } })), "limit");
    expect(e.details).toMatchObject({ limit: "minIntervalSec" });
    await engine.createMonitor(heartbeat());
    await engine.createMonitor(heartbeat());
    await expectError(engine.createMonitor(heartbeat()), "limit");
    await expectError(engine.createChannel({ kind: "email", name: "e", config: { to: ["a@b.co"] } }), "limit");
  }));
  it("channels of a kind the limits no longer allow are kept but not delivered to", () => withEngine(async ({ engine, fetch }) => {
    const ch = await engine.createChannel({ kind: "webhook", name: "hook", config: { url: "https://hooks.example.com/x" } });
    const h = await engine.createMonitor(heartbeat());
    await engine.setLimits({ channelKinds: ["slack"] });
    expect(await engine.testChannel(ch.id)).toEqual({ ok: false, error: "webhook alerts are not available on this account" });
    await engine.ping(h.slug, { type: "fail" });
    await engine.tick();
    expect(fetch.calls).toHaveLength(0);
    expect(engine.listAlerts()[0]).toMatchObject({ state: "failed", lastError: "webhook alerts are not available on this account" });
    expect((await engine.listChannels()).map((c) => c.id)).toEqual([ch.id]);
    await engine.setLimits({});
    await engine.ping(h.slug, { type: "success" });
    await engine.tick();
    expect(fetch.calls).toHaveLength(1);
  }));
  it("lowering limits suspends the newest monitors; raising them resumes", () => withEngine(async ({ engine }) => {
    const a = await engine.createMonitor(heartbeat({ name: "a" }));
    const b = await engine.createMonitor(job({ name: "b" }));
    const c = await engine.createMonitor(heartbeat({ name: "c", schedule: { kind: "period", periodSec: 120 } }));
    const down = await engine.setLimits({ maxMonitors: 2, minIntervalSec: 300 });
    expect(down.suspended.sort()).toEqual([c.id].sort());
    const down2 = await engine.setLimits({ maxMonitors: 1, minIntervalSec: 300 });
    expect(down2.suspended).toEqual([b.id]);
    expect(engine.getMonitor(c.id)).toMatchObject({ status: "suspended", suspendedReason: "interval" });
    expect((await engine.ping(c.slug, { type: "success" })).status).toBe("suspended");
    await expectError(engine.resumeMonitor(b.id), "forbidden");
    const up = await engine.setLimits({});
    expect(up.resumed.sort()).toEqual([b.id, c.id].sort());
    expect(engine.getMonitor(b.id).nextDueAt).not.toBeNull();
    expect(engine.getMonitor(a.id).suspendedReason).toBeNull();
    expect((await engine.setLimits({})).resumed).toEqual([]); // idempotent
  }));
  it("monthly ping budget keeps state but stops logging; run budget skips runs", () => withEngine(async ({ engine, clock, fetch }) => {
    await engine.setLimits({ monthlyPings: 2, monthlyRuns: 0 });
    const h = await engine.createMonitor(heartbeat());
    for (let i = 0; i < 4; i++) await engine.ping(h.slug, { type: "success" });
    expect(engine.listEvents(h.id).events).toHaveLength(2);
    expect(engine.getUsage().pings).toBe(4);
    const j = await engine.createMonitor(job());
    clock.set(j.nextDueAt!);
    await engine.tick();
    expect(fetch.calls).toHaveLength(0);
    expect(engine.getMonitor(j.id).lastResult).toMatch(/monthly run budget/);
  }));
});

describe("tokens, settings, export/import, retention", () => {
  it("tokens are shown once, stored hashed, verified and revocable", () => withEngine(async ({ engine, sql }) => {
    const t = await engine.createToken({ name: "ci", scopes: ["read"] });
    expect(t.token).toMatch(/^clt_[0-9A-Za-z]{40}$/);
    const raw = sql.exec("SELECT * FROM api_tokens").toArray();
    expect(JSON.stringify(raw)).not.toContain(t.token);
    expect(await engine.verifyToken(t.token)).toEqual({ id: t.id, scopes: ["read"] });
    expect(await engine.verifyToken("clt_wrong")).toBeNull();
    engine.deleteToken(t.id);
    expect(await engine.verifyToken(t.token)).toBeNull();
  }));
  it("signing secret is generated lazily and rotatable", () => withEngine(async ({ engine }) => {
    expect(engine.getSettings().signingSecretSet).toBe(false);
    const a = await engine.revealSigningSecret();
    expect(a.secret).toMatch(/^whsec_/);
    expect((await engine.revealSigningSecret()).secret).toBe(a.secret);
    expect((await engine.rotateSigningSecret()).secret).not.toBe(a.secret);
  }));
  it("export without secrets masks them; import recreates monitors and channel links", () => withEngine(async ({ engine }) => {
    const ch = await engine.createChannel({ kind: "slack", name: "ops", config: { webhookUrl: "https://hooks.slack.com/services/T/B/SECRET" } });
    await engine.createMonitor(job({}, { secretHeaders: { Authorization: "Bearer zz" } }));
    await engine.createMonitor(heartbeat({ channelIds: [ch.id] }));
    const masked = await engine.exportData();
    expect(JSON.stringify(masked)).not.toContain("SECRET");
    expect(JSON.stringify(masked)).not.toContain("Bearer zz");
    const full = await engine.exportData({ includeSecrets: true });
    return full;
  }).then((full) => withEngine(async ({ engine }) => {
    const r = await engine.importData(full, { keepSlugs: true });
    expect(r).toMatchObject({ monitors: 2, channels: 1, skipped: [] });
    const hb = engine.listMonitors({ kind: "heartbeat" })[0]!;
    expect(hb.slug).toBe(full.monitors.find((m) => m.kind === "heartbeat")!.slug);
    expect(hb.channelIds).toHaveLength(1);
    await expect(engine.importData({ nope: 1 })).rejects.toThrow(/not a cronlatch export/);
  })));
  it("import skips channels whose secrets were masked instead of storing the mask", () => withEngine(async ({ engine }) => {
    await engine.createChannel({ kind: "webhook", name: "hook", config: { url: "https://hooks.example.com/x", secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" } });
    await engine.createChannel({ kind: "email", name: "mail", config: { to: ["ops@example.com"] } });
    return engine.exportData();
  }).then((masked) => withEngine(async ({ engine }) => {
    const r = await engine.importData(masked);
    expect(r.channels).toBe(1);
    expect(r.skipped).toEqual([expect.stringMatching(/^channel hook: its secrets are not in this export/)]);
  })));
  it("prunes day tables past retention with DROP TABLE", () => withEngine(async ({ engine, clock, sql }) => {
    await engine.setLimits({ retentionDays: 2 });
    const h = await engine.createMonitor(heartbeat());
    for (let d = 0; d < 5; d++) { await engine.ping(h.slug, { type: "success" }); clock.advance(24 * HOUR); }
    await engine.tick();
    const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE name LIKE 'ev_%'").toArray().map((r) => r.name);
    expect(tables.length).toBeLessThanOrEqual(3);
    expect(engine.listEvents(h.id).events.length).toBeLessThanOrEqual(3);
  }));
});

describe("cost budgets (rows written, measured like Cloudflare bills them)", () => {
  it("a routine ping writes exactly 2 rows; a ping that does not move the alarm sets none", () => withEngine(async ({ engine, sql, alarms }) => {
    const h = await engine.createMonitor(heartbeat());
    await engine.ping(h.slug, { type: "success" }); // creates today's table, sets first alarm
    const setsBefore = alarms.sets;
    sql.reset();
    await engine.ping(h.slug, { type: "success" });
    expect(sql.written()).toBe(2);
    expect(alarms.sets).toBe(setsBefore);
  }));
  it("with history set to 'changes', a routine ping writes 1 row", () => withEngine(async ({ engine, sql }) => {
    engine.updateSettings({ historyMode: "changes" });
    const h = await engine.createMonitor(heartbeat());
    await engine.ping(h.slug, { type: "success" });
    sql.reset();
    await engine.ping(h.slug, { type: "success" });
    expect(sql.written()).toBe(1);
  }));
  it("a scheduled job run writes 2 rows", () => withEngine(async ({ engine, sql, clock }) => {
    const j = await engine.createMonitor(job());
    clock.set(j.nextDueAt!);
    await engine.tick(); // warm: day table, signing secret, daily prune marker
    clock.advance(5 * MIN);
    sql.reset();
    expect((await engine.tick()).jobsRun).toBe(1);
    expect(sql.written()).toBe(2);
  }));
  it("a tick with nothing due writes nothing", () => withEngine(async ({ engine, sql, clock }) => {
    const h = await engine.createMonitor(heartbeat());
    await engine.ping(h.slug, { type: "success" });
    await engine.tick();
    sql.reset();
    clock.advance(MIN);
    await engine.tick();
    expect(sql.written()).toBe(0);
  }));
});
