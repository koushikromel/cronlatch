import { describe, expect, it } from "vitest";
import { evaluate, jsonPath } from "../src/assertions";
import { checkUrl } from "../src/guard";
import { randomString, sha256Hex, timingSafeEqual } from "../src/ids";
import { cronError, describeSchedule, explainCron, minIntervalSec, nextAfter, nextRuns } from "../src/schedule";
import { SecretBox } from "../src/secretbox";
import { generateSigningSecret, signedHeaders, signPayload, verifySignature } from "../src/signing";
import type { OutboundResult } from "../src/fetcher";

const T = Date.UTC(2026, 11, 4, 12, 7, 30);

describe("schedule", () => {
  it("period adds seconds", () => {
    expect(nextAfter({ kind: "period", periodSec: 300 }, T)).toBe(T + 300_000);
  });
  it("cron next run is strictly after and minute aligned", () => {
    const n = nextAfter({ kind: "cron", cron: "*/15 * * * *", tz: "UTC" }, T);
    expect(new Date(n).toISOString()).toBe("2026-12-04T12:15:00.000Z");
    const exact = Date.UTC(2026, 11, 4, 12, 15);
    expect(nextAfter({ kind: "cron", cron: "*/15 * * * *", tz: "UTC" }, exact)).toBe(exact + 15 * 60_000);
  });
  it("cron respects timezone (Asia/Kolkata, UTC+5:30)", () => {
    const n = nextAfter({ kind: "cron", cron: "0 9 * * *", tz: "Asia/Kolkata" }, T);
    expect(new Date(n).toISOString()).toBe("2026-12-05T03:30:00.000Z");
  });
  it("handles DST spring-forward and fall-back in America/New_York", () => {
    const spring = nextRuns({ kind: "cron", cron: "30 2 * * *", tz: "America/New_York" }, Date.UTC(2026, 2, 7), 3).map((t) => new Date(t).toISOString());
    expect(spring).toEqual(["2026-03-07T07:30:00.000Z", "2026-03-08T07:00:00.000Z", "2026-03-09T06:30:00.000Z"]);
    const fall = nextRuns({ kind: "cron", cron: "30 1 * * *", tz: "America/New_York" }, Date.UTC(2026, 9, 31), 3).map((t) => new Date(t).toISOString());
    expect(fall).toEqual(["2026-10-31T05:30:00.000Z", "2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z"]);
  });
  it("validates expressions and timezones", () => {
    expect(cronError("*/5 * * * *")).toBeNull();
    expect(cronError("@daily")).toBeNull();
    expect(cronError("* * * *")).toMatch(/5 fields/);
    expect(cronError("0 0 * * * *")).toMatch(/5 fields/);
    expect(cronError("61 * * * *")).toMatch(/invalid/);
    expect(cronError("0 0 * * *", "Mars/Olympus")).toMatch(/timezone/);
    expect(cronError("0 0 30 2 *")).not.toBeNull(); // Feb 30 never fires
  });
  it("computes minimum interval", () => {
    expect(minIntervalSec({ kind: "cron", cron: "*/5 * * * *", tz: "UTC" }, T)).toBe(300);
    expect(minIntervalSec({ kind: "cron", cron: "0,1 * * * *", tz: "UTC" }, T)).toBe(60);
    expect(minIntervalSec({ kind: "period", periodSec: 600 })).toBe(600);
  });
  it("describes schedules", () => {
    expect(describeSchedule({ kind: "period", periodSec: 3600 })).toBe("every 1 hour");
    expect(describeSchedule({ kind: "period", periodSec: 600 })).toBe("every 10 minutes");
    expect(describeSchedule({ kind: "cron", cron: "0 3 * * *", tz: "UTC" })).toBe("every day at 03:00 (UTC)");
    expect(describeSchedule({ kind: "cron", cron: "5 4 L * *", tz: "UTC" })).toBe("5 4 L * * (UTC)");
  });
  it("explains common cron shapes in plain English", () => {
    const cases: [string, string | null][] = [
      ["* * * * *", "every minute"],
      ["*/15 * * * *", "every 15 minutes"],
      ["7 * * * *", "every hour at :07"],
      ["30 2 * * *", "every day at 02:30"],
      ["0 9 * * 1-5", "on weekdays at 09:00"],
      ["0 9,17 * * *", "every day at 09:00, 17:00"],
      ["0 */6 * * *", "every 6 hours at :00, every day"],
      ["0 0 1 * *", "on the 1st of the month at 00:00"],
      ["0 8 * * 0", "on Sunday at 08:00"],
      ["0 8 * * 7", "on Sunday at 08:00"],
      ["15 10 * * 1,3", "on Monday, Wednesday at 10:15"],
      ["0 0 1 1 *", "on the 1st of the month in January at 00:00"],
      ["@daily", "every day at 00:00"],
      ["0 9-17 * * 1-5", "every hour from 09:00 to 17:00, on weekdays"],
      ["5 4 L * *", null],
      ["0 0 * * MON", null],
    ];
    for (const [c, want] of cases) expect(explainCron(c), c).toBe(want);
  });
});

describe("guard", () => {
  const blocked = [
    "http://localhost/x", "http://127.0.0.1/", "http://10.1.2.3/", "http://172.20.0.1/", "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data", "http://100.64.0.1/", "http://0.0.0.0/", "http://[::1]/", "http://[fd00::1]/",
    "http://[fe80::1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://0x7f.0.0.1/", "http://2130706433/",
    "http://printer.local/", "http://db.internal/", "http://intranet/", "ftp://example.com/", "file:///etc/passwd",
    "http://user:pass@example.com/", "http://example.com:22/", "http://224.0.0.1/",
  ];
  for (const u of blocked) it(`blocks ${u}`, () => expect(checkUrl(u).ok).toBe(false));
  const allowed = ["https://example.com/api/cron", "http://example.com:8080/x", "https://1.1.1.1/", "https://[2606:4700:4700::1111]/", "https://my-app.vercel.app/api/cron?x=1"];
  for (const u of allowed) it(`allows ${u}`, () => expect(checkUrl(u).ok).toBe(true));
  it("blocks own hosts and their subdomains", () => {
    expect(checkUrl("https://cron.example.com/ping/x", { blockedHosts: ["cron.example.com"] }).ok).toBe(false);
    expect(checkUrl("https://a.cron.example.com/", { blockedHosts: ["cron.example.com"] }).ok).toBe(false);
    expect(checkUrl("https://notcron.example.com/", { blockedHosts: ["cron.example.com"] }).ok).toBe(true);
  });
  it("allowPrivate opens local targets for development", () => {
    expect(checkUrl("http://127.0.0.1:9999/", { allowPrivate: true }).ok).toBe(true);
  });
});

describe("assertions", () => {
  const res = (p: Partial<OutboundResult>): OutboundResult => ({ ok: true, status: 200, durationMs: 120, body: "", error: null, finalUrl: "", subrequests: 1, ...p });
  it("defaults to requiring 2xx", () => {
    expect(evaluate(res({ status: 204 }), []).ok).toBe(true);
    expect(evaluate(res({ status: 500 }), []).failures[0]).toMatch(/2xx/);
  });
  it("transport errors fail", () => {
    expect(evaluate(res({ ok: false, status: null, error: "timed out" }), []).failures).toEqual(["timed out"]);
  });
  it("status, body, regex, json path, duration", () => {
    const r = res({ status: 202, body: '{"ok":true,"data":{"items":[{"n":3}]}}', durationMs: 900 });
    expect(evaluate(r, [{ type: "status", in: [202] }]).ok).toBe(true);
    expect(evaluate(r, [{ type: "body_contains", value: '"ok":true' }]).ok).toBe(true);
    expect(evaluate(r, [{ type: "body_not_contains", value: "error" }]).ok).toBe(true);
    expect(evaluate(r, [{ type: "body_regex", pattern: '"n":\\d+' }]).ok).toBe(true);
    expect(evaluate(r, [{ type: "json_path", path: "data.items[0].n", equals: 3 }]).ok).toBe(true);
    expect(evaluate(r, [{ type: "json_path", path: "$.ok", equals: true }]).ok).toBe(true);
    const bad = evaluate(r, [{ type: "json_path", path: "data.missing", equals: 1 }, { type: "max_duration", ms: 500 }, { type: "status", in: [200] }]);
    expect(bad.failures).toHaveLength(3);
  });
  it("json path helper", () => {
    expect(jsonPath({ a: [{ b: null }] }, "a[0].b")).toEqual({ found: true, value: null });
    expect(jsonPath({ a: 1 }, "a.b")).toEqual({ found: false });
    expect(jsonPath("x", "a")).toEqual({ found: false });
  });
  it("non-JSON body fails json_path", () => {
    expect(evaluate(res({ body: "<html>" }), [{ type: "json_path", path: "a", equals: 1 }]).failures).toEqual(["response is not valid JSON"]);
  });
});

describe("signing (Standard Webhooks)", () => {
  it("matches the Standard Webhooks reference vector", async () => {
    // Test vector from the standard-webhooks reference implementation.
    const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    const sig = await signPayload(secret, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}');
    expect(sig).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });
  it("round-trips and rejects tampering, staleness and wrong secrets", async () => {
    const secret = generateSigningSecret();
    const now = Date.now();
    const h = await signedHeaders(secret, "body", { id: "run_1", nowMs: now });
    const hdr = { id: h["webhook-id"]!, timestamp: h["webhook-timestamp"]!, signature: h["webhook-signature"]! };
    expect(await verifySignature(secret, hdr, "body", { nowMs: now })).toBe(true);
    expect(await verifySignature(secret, hdr, "body2", { nowMs: now })).toBe(false);
    expect(await verifySignature(secret, hdr, "body", { nowMs: now + 301_000 })).toBe(false);
    expect(await verifySignature(generateSigningSecret(), hdr, "body", { nowMs: now })).toBe(false);
    expect(await verifySignature(secret, { ...hdr, signature: `v1,bogus ${hdr.signature}` }, "body", { nowMs: now })).toBe(true);
    expect(await verifySignature(secret, { id: null, timestamp: null, signature: null }, "body")).toBe(false);
  });
});

describe("secretbox", () => {
  it("seals and opens, binds context, rejects wrong key", async () => {
    const box = new SecretBox("a-very-long-encryption-key");
    const s = await box.seal("hunter2", "ctx:1");
    expect(s.startsWith("v1.")).toBe(true);
    expect(s).not.toContain("hunter2");
    expect(await box.open(s, "ctx:1")).toBe("hunter2");
    await expect(box.open(s, "ctx:2")).rejects.toThrow();
    await expect(new SecretBox("another-long-encryption-key").open(s, "ctx:1")).rejects.toThrow();
    expect(() => new SecretBox("short")).toThrow(/16/);
  });
});

describe("ids", () => {
  it("random strings use the alphabet and differ", () => {
    const a = randomString(22);
    expect(a).toMatch(/^[0-9A-Za-z]{22}$/);
    expect(randomString(22)).not.toBe(a);
  });
  it("sha256 and constant-time compare", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
  });
});
