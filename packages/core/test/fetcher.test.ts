import { describe, expect, it } from "vitest";
import { guardedFetch } from "../src/fetcher";
import { deliver } from "../src/notify/deliver";
import { fakeFetch, memoryEmail } from "../src/testkit";
import { verifySignature } from "../src/signing";

const req = (p = {}) => ({ url: "https://example.com/job", method: "POST", headers: { a: "1" }, body: "hello", timeoutMs: 2000, ...p });

describe("guardedFetch", () => {
  it("sends method, headers, body, user agent", async () => {
    const f = fakeFetch(() => new Response("done", { status: 201 }));
    const r = await guardedFetch(req(), { fetch: f, guard: {} });
    expect(r).toMatchObject({ ok: true, status: 201, body: "done", subrequests: 1 });
    expect(f.calls[0]).toMatchObject({ method: "POST", body: "hello" });
    expect(f.calls[0]!.headers["user-agent"]).toMatch(/^cronlatch\//);
  });
  it("follows redirects but re-checks every hop", async () => {
    const f = fakeFetch((r) => r.url.endsWith("/job") ? new Response(null, { status: 302, headers: { location: "http://169.254.169.254/meta" } }) : new Response("x"));
    const r = await guardedFetch(req(), { fetch: f, guard: {} });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/blocked target/);
    expect(f.calls).toHaveLength(1);
  });
  it("303 switches to GET and limits redirects", async () => {
    const f = fakeFetch((r) => r.url.endsWith("/job") ? new Response(null, { status: 303, headers: { location: "/next" } }) : new Response("fin"));
    const r = await guardedFetch(req(), { fetch: f, guard: {} });
    expect(r).toMatchObject({ ok: true, body: "fin", subrequests: 2 });
    expect(f.calls[1]).toMatchObject({ method: "GET", url: "https://example.com/next" });
    const loop = fakeFetch(() => new Response(null, { status: 307, headers: { location: "/again" } }));
    expect((await guardedFetch(req(), { fetch: loop, guard: {} })).error).toMatch(/too many redirects/);
  });
  it("times out", async () => {
    const f = fakeFetch(() => ({ hang: true }));
    const r = await guardedFetch(req({ timeoutMs: 50 }), { fetch: f, guard: {} });
    expect(r.error).toMatch(/timed out after 50 ms/);
  });
  it("caps the response size", async () => {
    const f = fakeFetch(() => new Response("x".repeat(10_000)));
    const r = await guardedFetch(req(), { fetch: f, guard: {}, maxBytes: 100 });
    expect(r.body.length).toBe(100);
  });
  it("network errors are reported", async () => {
    const f = fakeFetch(() => ({ throws: "connection refused" }));
    expect((await guardedFetch(req(), { fetch: f, guard: {} })).error).toMatch(/connection refused/);
  });
});

describe("alert delivery", () => {
  const alert = { kind: "down" as const, monitor: { id: "mon_1", name: "Nightly backup", kind: "heartbeat" as const }, reason: "No ping", at: Date.UTC(2026, 11, 4), url: "https://c.example/monitors/mon_1" };
  it("telegram", async () => {
    const f = fakeFetch(() => new Response("{}"));
    const r = await deliver("telegram", { botToken: "123:abc", chatId: "-100" }, alert, { fetch: f, guard: {}, email: null });
    expect(r.ok).toBe(true);
    expect(f.calls[0]!.url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    expect(JSON.parse(f.calls[0]!.body)).toMatchObject({ chat_id: "-100" });
    expect(JSON.parse(f.calls[0]!.body).text).toContain("DOWN: Nightly backup");
  });
  it("slack and discord", async () => {
    const f = fakeFetch(() => new Response("ok"));
    await deliver("slack", { webhookUrl: "https://hooks.slack.com/services/T/B/X" }, alert, { fetch: f, guard: {}, email: null });
    await deliver("discord", { webhookUrl: "https://discord.com/api/webhooks/1/abc" }, alert, { fetch: f, guard: {}, email: null });
    expect(JSON.parse(f.calls[0]!.body).text).toContain("*DOWN: Nightly backup*");
    expect(JSON.parse(f.calls[1]!.body).embeds[0].color).toBe(0xdc2626);
  });
  it("signed webhook verifies with Standard Webhooks", async () => {
    const f = fakeFetch(() => new Response("ok"));
    const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    await deliver("webhook", { url: "https://hooks.example.com/in", secret }, alert, { fetch: f, guard: {}, email: null });
    const c = f.calls[0]!;
    expect(JSON.parse(c.body)).toMatchObject({ type: "monitor.down", monitor: { id: "mon_1" } });
    expect(await verifySignature(secret, { id: c.headers["webhook-id"]!, timestamp: c.headers["webhook-timestamp"]!, signature: c.headers["webhook-signature"]! }, c.body)).toBe(true);
  });
  it("webhook to a private target is blocked", async () => {
    const r = await deliver("webhook", { url: "http://10.0.0.1/hook" }, alert, { fetch: fakeFetch(), guard: {}, email: null });
    expect(r.error).toMatch(/blocked/);
  });
  it("non-2xx is a failure", async () => {
    const r = await deliver("slack", { webhookUrl: "https://hooks.slack.com/services/x" }, alert, { fetch: fakeFetch(() => new Response("no", { status: 404 })), guard: {}, email: null });
    expect(r).toMatchObject({ ok: false, error: "HTTP 404: no" });
  });
  it("email uses the configured sender, or fails clearly", async () => {
    const email = memoryEmail();
    expect((await deliver("email", { to: ["a@b.co"] }, alert, { fetch: fakeFetch(), guard: {}, email })).ok).toBe(true);
    expect(email.sent[0]!.subject).toContain("DOWN: Nightly backup");
    expect((await deliver("email", { to: ["a@b.co"] }, alert, { fetch: fakeFetch(), guard: {}, email: null })).error).toMatch(/not configured/);
  });
});
