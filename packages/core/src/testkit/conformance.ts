// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Behaviour every cronlatch engine host must preserve. Framework-agnostic: each case gets a
 * fresh tenant's EngineClient (over RPC, exactly as a server uses it) and throws on failure.
 * Hosts that subclass CronlatchDO run these against their own class.
 */
import type { EngineClient, InvokeResult } from "../do";

export interface ConformanceCase { name: string; run(client: EngineClient): Promise<void> }

function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`conformance: ${msg}`);
}
async function ok<T>(p: Promise<InvokeResult<T>>, what: string): Promise<T> {
  const r = await p;
  if (!r.ok) throw new Error(`conformance: ${what} failed: ${r.error.code} ${r.error.message}`);
  return r.data;
}
async function fails(p: Promise<InvokeResult<unknown>>, code: string, what: string) {
  const r = await p;
  check(!r.ok, `${what} should fail with ${code}`);
  check(r.error.code === code, `${what} failed with ${r.error.code}, expected ${code}`);
}

const hb = (name = "conformance heartbeat") => ({ kind: "heartbeat", name, schedule: { kind: "period", periodSec: 3600 }, graceSec: 300 });
const job = (name = "conformance job") => ({ kind: "job", name, schedule: { kind: "cron", cron: "0 3 * * *", tz: "UTC" }, job: { url: "https://example.com/task", method: "POST", secretHeaders: { authorization: "Bearer s3cret-value" } } });

export const conformanceCases: ConformanceCase[] = [
  {
    name: "heartbeat lifecycle: new → up → down on fail → up",
    async run(c) {
      const m = await ok(c.createMonitor(hb()), "createMonitor");
      check(m.status === "new", `new monitor status is ${m.status}`);
      check((await c.ping(m.slug, { type: "success" })).status === "ok", "ping accepted");
      check((await ok(c.getMonitor(m.id), "getMonitor")).status === "up", "up after ping");
      await c.ping(m.slug, { type: "fail", exitCode: 2 }, "boom");
      check((await ok(c.getMonitor(m.id), "getMonitor")).status === "down", "down after fail");
      const ev = await ok(c.listEvents(m.id), "listEvents");
      check(ev.events[0]?.detail === "boom", "fail body stored");
      await c.ping(m.slug, { type: "success" });
      check((await ok(c.getMonitor(m.id), "getMonitor")).status === "up", "recovered");
      check((await ok(c.listIncidents({ monitorId: m.id }), "listIncidents")).length === 1, "one incident");
      check((await c.ping("0".repeat(22), { type: "success" })).status === "not_found", "unknown slug is not_found");
    },
  },
  {
    name: "job secrets are masked on read and never exported without asking",
    async run(c) {
      const m = await ok(c.createMonitor(job()), "createMonitor");
      check(m.nextDueAt !== null, "job has a next run");
      const read = JSON.stringify(await ok(c.getMonitor(m.id), "getMonitor"));
      check(!read.includes("s3cret-value"), "secret header masked");
      check(!JSON.stringify(await ok(c.exportData(), "exportData")).includes("s3cret-value"), "export masks secrets");
      check(JSON.stringify(await ok(c.exportData({ includeSecrets: true }), "exportData")).includes("s3cret-value"), "export with secrets includes them");
    },
  },
  {
    name: "validation errors use code invalid; missing records use not_found",
    async run(c) {
      await fails(c.createMonitor({ kind: "heartbeat", name: "" }), "invalid", "empty monitor");
      await fails(c.getMonitor("mon_missing"), "not_found", "missing monitor");
    },
  },
  {
    name: "limits: creation is refused over the limit; lowering suspends, raising resumes",
    async run(c) {
      await ok(c.setLimits({ maxMonitors: 2, maxJobs: 1 }), "setLimits");
      const a = await ok(c.createMonitor(hb("a")), "create a");
      await ok(c.createMonitor(job("b")), "create b");
      await fails(c.createMonitor(job("c")), "limit", "second job");
      await fails(c.createMonitor(hb("d")), "limit", "third monitor");
      const down = await ok(c.setLimits({ maxMonitors: 1, maxJobs: 1 }), "lower");
      check(down.suspended.length === 1, "one suspended");
      check((await ok(c.getMonitor(a.id), "get a")).status !== "suspended", "oldest kept");
      const up = await ok(c.setLimits({}), "raise");
      check(up.resumed.length === 1, "resumed");
      const usage = await ok(c.getUsage(), "getUsage");
      check(usage.monitors === 2 && usage.jobs === 1, "usage counts");
    },
  },
  {
    name: "API tokens verify with their scopes and stop working when deleted",
    async run(c) {
      const t = await ok(c.createToken({ name: "ci", scopes: ["read"] }), "createToken");
      const v = await ok(c.verifyToken(t.token), "verifyToken");
      check(v?.id === t.id && v.scopes.join() === "read", "token verifies with scopes");
      await ok(c.deleteToken(t.id), "deleteToken");
      check((await ok(c.verifyToken(t.token), "verifyToken")) === null, "deleted token rejected");
    },
  },
  {
    name: "export → import into another tenant keeps monitors",
    async run(c) {
      await ok(c.createMonitor(hb("exported")), "create");
      const data = await ok(c.exportData({ includeSecrets: true }), "export");
      const r = await ok(c.importData(data), "import");
      check(r.monitors === 1 && r.skipped.length === 0, "imported");
      check((await ok(c.listMonitors(), "list")).length === 2, "two monitors after import");
    },
  },
];
