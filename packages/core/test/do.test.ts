import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { engineClient } from "../src/do";
import type { Tenant } from "./worker";

const ns = () => (env as unknown as { TENANT: DurableObjectNamespace<Tenant> }).TENANT;
const raw = () => ns().get(ns().idFromName(`do-${Math.random()}`));
const stub = () => { const r = raw(); return Object.assign(engineClient(r), { id: r.id, raw: r }); };

describe("CronlatchDO over RPC", () => {
  it("invoke wraps results and errors in an envelope", async () => {
    const s = stub();
    const ok = await s.createMonitor({ kind: "heartbeat", name: "x", schedule: { kind: "period", periodSec: 600 } });
    expect(ok.ok).toBe(true);
    const bad = await s.getMonitor("mon_nope");
    expect(bad).toEqual({ ok: false, error: { code: "not_found", message: "monitor not found", details: undefined } });
  });
  it("only allow-listed methods are reachable", async () => {
    const r = (await raw().invoke("tick", [])) as { ok: boolean };
    expect(r.ok).toBe(false);
  });
  it("pings and alarms work through the real Durable Object", async () => {
    const s = stub();
    const m = await s.createMonitor({ kind: "heartbeat", name: "x", schedule: { kind: "period", periodSec: 600 } });
    if (!m.ok) throw new Error("create failed");
    expect(await s.ping(m.data.slug, { type: "success" })).toEqual({ status: "ok", message: "OK" });
    expect(await s.ping("nope", { type: "success" })).toMatchObject({ status: "not_found" });
    const alarm = await runInDurableObject(s.raw, (_i, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThan(Date.now() + 9 * 60_000);
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    const after = await s.getMonitor(m.data.id);
    expect(after.ok && after.data.status).toBe("up");
  });
  it("jobs cannot target the instance's own public host", async () => {
    const r = await stub().createMonitor({ kind: "job", name: "loop", schedule: { kind: "period", periodSec: 600 }, job: { url: "https://cron.example.com/ping/abc" } });
    expect(r).toMatchObject({ ok: false, error: { code: "invalid" } });
  });
  it("state survives eviction (persisted in SQLite)", async () => {
    const s = stub();
    const m = await s.createMonitor({ kind: "heartbeat", name: "persist", schedule: { kind: "period", periodSec: 600 } });
    if (!m.ok) throw new Error("create failed");
    await s.ping(m.data.slug, { type: "success" });
    await evictDurableObject(s.raw);
    const again = await engineClient(ns().get(s.id)).getMonitor(m.data.id);
    expect(again.ok && again.data).toMatchObject({ name: "persist", status: "up" });
  });
});
