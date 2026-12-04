import { describe, expect, it, vi } from "vitest";
import { Cronlatch, CronlatchError, monitor, ping, sign, signalUrl, verifyRequest, verifySignature } from "../src/index";

// Reference vector from the Standard Webhooks specification test suite.
const REF = { secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", id: "msg_p5jXN8AQM9LWM0D4loKWxJek", timestamp: "1614265330", body: '{"test": 2432232314}', signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=" };

describe("verifySignature", () => {
  const now = 1614265330 * 1000;
  it("accepts the Standard Webhooks reference vector", async () => {
    expect(await sign(REF.secret, REF.id, REF.timestamp, REF.body)).toBe(REF.signature);
    expect(await verifySignature({ ...REF, now })).toBe(true);
    expect(await verifySignature({ ...REF, signature: `v1,bogus ${REF.signature}`, now })).toBe(true);
  });
  it("rejects tampering, stale timestamps and missing headers", async () => {
    expect(await verifySignature({ ...REF, body: '{"test": 1}', now })).toBe(false);
    expect(await verifySignature({ ...REF, id: "msg_other", now })).toBe(false);
    expect(await verifySignature({ ...REF, now: now + 301_000 })).toBe(false);
    expect(await verifySignature({ ...REF, now: now - 301_000 })).toBe(false);
    expect(await verifySignature({ ...REF, now: now + 3600_000, toleranceSec: 7200 })).toBe(true);
    expect(await verifySignature({ ...REF, signature: null, now })).toBe(false);
    expect(await verifySignature({ ...REF, secret: "whsec_not base64!!", now })).toBe(false);
    expect(await verifySignature({ ...REF, signature: "v2," + REF.signature.slice(3), now })).toBe(false);
  });
  it("verifies a Fetch Request without consuming its body", async () => {
    const req = new Request("https://app.example/hook", { method: "POST", body: REF.body, headers: { "webhook-id": REF.id, "webhook-timestamp": REF.timestamp, "webhook-signature": REF.signature } });
    expect(await verifyRequest(req, REF.secret, { now })).toBe(true);
    expect(await req.text()).toBe(REF.body);
  });
});

describe("ping", () => {
  it("builds signal URLs and normalises suffixes", () => {
    const u = "https://c.example/ping/abc";
    expect(signalUrl(u)).toBe(u);
    expect(signalUrl(`${u}/`, "start")).toBe(`${u}/start`);
    expect(signalUrl(`${u}/start`, "fail")).toBe(`${u}/fail`);
    expect(signalUrl(u, 0)).toBe(`${u}/0`);
    expect(signalUrl(`${u}/1`, 3)).toBe(`${u}/3`);
    expect(() => signalUrl(u, 256)).toThrow(RangeError);
  });
  it("retries 5xx and network errors, then gives up without throwing", async () => {
    const calls: string[] = [];
    const responses = [() => { throw new TypeError("network"); }, () => new Response("", { status: 503 }), () => new Response("OK")];
    const f = vi.fn(async (url: string) => { calls.push(url); return responses.shift()!(); }) as unknown as typeof fetch;
    expect(await ping("https://c.example/ping/abc", "success", { fetch: f, retries: 2 })).toBe(true);
    expect(calls).toHaveLength(3);
    const down = vi.fn(async () => { throw new TypeError("offline"); }) as unknown as typeof fetch;
    expect(await ping("https://c.example/ping/abc", "start", { fetch: down, retries: 0 })).toBe(false);
    const gone = vi.fn(async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    expect(await ping("https://c.example/ping/abc", "success", { fetch: gone, retries: 3 })).toBe(false);
    expect(gone).toHaveBeenCalledTimes(1);
  });
  it("posts bodies, keeping the last 10 KB", async () => {
    let sent = "";
    const f = vi.fn(async (_u: string, init: RequestInit) => { sent = String(init.body); return new Response("OK"); }) as unknown as typeof fetch;
    await ping("https://c.example/ping/abc", 1, { fetch: f, body: "a".repeat(20_000) + "THE END" });
    expect(new TextEncoder().encode(sent).length).toBeLessThanOrEqual(10 * 1024);
    expect(sent.endsWith("THE END")).toBe(true);
    expect(sent.startsWith("…")).toBe(true);
  });
  it("monitor() reports start and success, or fail with the error, and passes results through", async () => {
    const urls: string[] = [];
    const bodies: (string | undefined)[] = [];
    const f = vi.fn(async (u: string, init: RequestInit) => { urls.push(u); bodies.push(init.body as string | undefined); return new Response("OK"); }) as unknown as typeof fetch;
    expect(await monitor("https://c.example/ping/k", async () => 42, { fetch: f })).toBe(42);
    expect(urls).toEqual(["https://c.example/ping/k/start", "https://c.example/ping/k"]);
    urls.length = 0;
    await expect(monitor("https://c.example/ping/k", () => { throw new Error("disk full"); }, { fetch: f })).rejects.toThrow("disk full");
    expect(urls).toEqual(["https://c.example/ping/k/start", "https://c.example/ping/k/fail"]);
    expect(bodies.at(-1)).toMatch(/^Error: disk full/);
  });
});

describe("API client", () => {
  function fakeServer() {
    const monitors: Record<string, unknown>[] = [];
    const seen: { method: string; url: string; auth: string | null; body: unknown }[] = [];
    const f = vi.fn(async (url: string, init: RequestInit) => {
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      seen.push({ method, url, auth: new Headers(init.headers).get("authorization"), body });
      const path = new URL(url).pathname;
      const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json" } });
      if (path === "/api/v1/monitors" && method === "GET") return json(monitors);
      if (path === "/api/v1/monitors" && method === "POST") { const m = { id: `mon_${monitors.length + 1}`, ...body }; monitors.push(m); return json(m, 201); }
      const m = /^\/api\/v1\/monitors\/([^/]+)$/.exec(path);
      if (m && method === "PATCH") { const x = monitors.find((y) => y.id === m[1])!; Object.assign(x, body); return json(x); }
      return json({ type: "about:blank", title: "Forbidden", status: 403, code: "limit_exceeded", detail: "monitor limit reached (3)" }, 403);
    }) as unknown as typeof fetch;
    return { f, seen, monitors };
  }
  it("sends the token, decodes problems into CronlatchError", async () => {
    const s = fakeServer();
    const c = new Cronlatch({ url: "https://c.example/", token: "clt_x", fetch: s.f });
    await c.monitors.list({ kind: "job" });
    expect(s.seen[0]).toMatchObject({ method: "GET", url: "https://c.example/api/v1/monitors?kind=job", auth: "Bearer clt_x" });
    const e = await c.monitors.run("mon_9").catch((x) => x);
    expect(e).toBeInstanceOf(CronlatchError);
    expect(e).toMatchObject({ status: 403, code: "limit_exceeded", message: "monitor limit reached (3)" });
  });
  it("ensureMonitor creates once, then updates by name", async () => {
    const s = fakeServer();
    const c = new Cronlatch({ url: "https://c.example", token: "t", fetch: s.f });
    const input = { kind: "heartbeat" as const, name: "backup", schedule: { kind: "period" as const, periodSec: 3600 } };
    expect((await c.ensureMonitor(input)).created).toBe(true);
    const again = await c.ensureMonitor({ ...input, graceSec: 120 });
    expect(again.created).toBe(false);
    expect(s.monitors).toHaveLength(1);
    expect(s.seen.at(-1)).toMatchObject({ method: "PATCH", body: { name: "backup", graceSec: 120, schedule: { kind: "period", periodSec: 3600 } } });
    expect(s.seen.at(-1)!.body).not.toHaveProperty("kind");
  });
});
