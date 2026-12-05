import { env, exports } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { VERSION } from "@cronlatch/core";

const BASE = "https://cron.example.com";
const ADMIN = "test-admin-token-0123456789abcdef";
const fetchApp = (path: string, init: RequestInit = {}) => (exports as unknown as { default: Fetcher }).default.fetch(new Request(`${BASE}${path}`, init));
const api = (path: string, init: RequestInit & { json?: unknown; token?: string | null } = {}) => {
  const headers = new Headers(init.headers);
  if (init.token !== null) headers.set("authorization", `Bearer ${init.token ?? ADMIN}`);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  return fetchApp(`/api/v1${path}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
};
const hb = { kind: "heartbeat", name: "nightly-backup", schedule: { kind: "period", periodSec: 86400 }, graceSec: 3600 };

describe("basics", () => {
  it("healthz and security headers", async () => {
    const r = await fetchApp("/healthz");
    expect(await r.json()).toEqual({ ok: true, version: VERSION });
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
  });
  it("refuses to run without secrets", async () => {
    const envShort = { ...env, ADMIN_TOKEN: "short" } as never;
    const ctx = () => createExecutionContext();
    const health = await worker.fetch(new Request(`${BASE}/healthz`), envShort, ctx());
    expect(health.status).toBe(500);
    expect(health.headers.get("content-type")).toMatch(/text\/plain/);
    expect(await health.text()).toMatch(/ADMIN_TOKEN/);

    const api = await worker.fetch(new Request(`${BASE}/api/v1/meta`), envShort, ctx());
    expect(api.status).toBe(500);
    expect(api.headers.get("content-type")).toMatch(/text\/plain/);
    expect(await api.text()).toMatch(/not configured/);

    const page = await worker.fetch(new Request(`${BASE}/`, { headers: { accept: "text/html" } }), envShort, ctx());
    expect(page.status).toBe(500);
    expect(page.headers.get("content-type")).toMatch(/text\/html/);
    const html = await page.text();
    expect(html).toMatch(/<h1>cronlatch is not configured<\/h1>/);
    expect(html).toMatch(/ADMIN_TOKEN secret \(at least 24 characters\)/);
    expect(html).toContain("https://github.com/koushikromel/cronlatch/blob/main/docs/self-hosting.md");
    expect(html).toMatch(/self-hosting docs/);
  });
  it("unknown API paths return problem JSON", async () => {
    const r = await api("/nope");
    expect(r.status).toBe(404);
    expect(r.headers.get("content-type")).toBe("application/problem+json");
  });
  it("public meta works without auth and hides settings", async () => {
    const r = await api("/meta", { token: null });
    expect(await r.json()).toEqual({ name: "cronlatch", version: VERSION, mode: "selfhost", authenticated: false, login: "admin-token" });
    const stale = await api("/meta", { token: null, headers: { cookie: "cl_session=v1.1.forged" } });
    expect(stale.status).toBe(200);
    expect(await stale.json()).toMatchObject({ authenticated: false });
    const wrong = await api("/meta", { token: "clt_wrongwrongwrongwrongwrongwrongwrongwrong" });
    expect(((await wrong.json()) as { authenticated: boolean }).authenticated).toBe(false);
    const a = (await (await api("/meta")).json()) as { authenticated: boolean; usage: { limits: unknown } };
    expect(a.authenticated).toBe(true);
    expect(a.usage.limits).toBeTruthy();
  });
});

describe("authentication", () => {
  it("rejects missing and wrong credentials", async () => {
    expect((await api("/monitors", { token: null })).status).toBe(401);
    expect((await api("/monitors", { token: "wrong" })).status).toBe(401);
    expect((await api("/monitors", { token: "clt_doesnotexist" })).status).toBe(401);
  });
  it("API tokens are scoped; token management needs admin", async () => {
    const t = (await (await api("/tokens", { method: "POST", json: { name: "ci", scopes: ["read"] } })).json()) as { token: string; id: string };
    expect((await api("/monitors", { token: t.token })).status).toBe(200);
    const w = await api("/monitors", { method: "POST", json: hb, token: t.token });
    expect(w.status).toBe(403);
    expect(((await w.json()) as { detail: string }).detail).toMatch(/write/);
    const rw = (await (await api("/tokens", { method: "POST", json: { name: "rw" } })).json()) as { token: string };
    expect((await api("/monitors", { method: "POST", json: hb, token: rw.token })).status).toBe(201);
    expect((await api("/tokens", { token: rw.token })).status).toBe(403);
    expect((await api(`/tokens/${t.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await api("/monitors", { token: t.token })).status).toBe(401);
  });
  it("dashboard session: login, CSRF protection, logout", async () => {
    const bad = await fetchApp("/auth/login", { method: "POST", headers: { origin: BASE, "content-type": "application/json" }, body: JSON.stringify({ token: "nope" }) });
    expect(bad.status).toBe(401);
    const cross = await fetchApp("/auth/login", { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: JSON.stringify({ token: ADMIN }) });
    expect(cross.status).toBe(403);
    const ok = await fetchApp("/auth/login", { method: "POST", headers: { origin: BASE, "content-type": "application/json" }, body: JSON.stringify({ token: ADMIN }) });
    expect(ok.status).toBe(200);
    const setCookie = ok.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/cl_session=v1\./);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    const cookie = setCookie.split(";")[0]!;
    expect((await api("/monitors", { token: null, headers: { cookie } })).status).toBe(200);
    expect((await api("/monitors", { method: "POST", json: hb, token: null, headers: { cookie } })).status).toBe(403);
    expect((await api("/monitors", { method: "POST", json: hb, token: null, headers: { cookie, origin: "https://evil.example" } })).status).toBe(403);
    expect((await api("/monitors", { method: "POST", json: hb, token: null, headers: { cookie, origin: BASE } })).status).toBe(201);
    expect((await api("/monitors", { token: null, headers: { cookie: "cl_session=v1.99999999999999.forged-signature-xxxxxxxxxx" } })).status).toBe(401);
    const out = await fetchApp("/auth/logout", { method: "POST" });
    expect(out.headers.get("set-cookie")).toMatch(/cl_session=;/);
  });
  it("rate limits failed logins per IP", async () => {
    const attempt = () => fetchApp("/auth/login", { method: "POST", headers: { origin: BASE, "cf-connecting-ip": "203.0.113.9", "content-type": "application/json" }, body: JSON.stringify({ token: "x" }) });
    for (let i = 0; i < 10; i++) expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(429);
  });
});

describe("monitors and pings over HTTP", () => {
  it("create → ping variants → events → badge", async () => {
    const created = await api("/monitors", { method: "POST", json: hb });
    expect(created.status).toBe(201);
    const m = (await created.json()) as { id: string; slug: string; pingUrl: string; badgeUrl: string; badgeId: string };
    expect(m.pingUrl).toBe(`${BASE}/ping/${m.slug}`);
    const g = await fetchApp(`/ping/${m.slug}`);
    expect(g.status).toBe(200);
    expect(await g.text()).toBe("OK");
    expect(g.headers.get("access-control-allow-origin")).toBe("*");
    expect((await fetchApp(`/ping/${m.slug}/start`, { method: "HEAD" })).status).toBe(200);
    expect((await fetchApp(`/ping/${m.slug}/0`, { method: "POST", body: "done" })).status).toBe(200);
    expect((await fetchApp(`/ping/${m.slug}/2`, { method: "POST", body: "exit 2: disk full" })).status).toBe(200);
    expect((await fetchApp(`/ping/${m.slug}/999`)).status).toBe(400);
    expect((await fetchApp(`/ping/${m.slug}/fail`)).status).toBe(200);
    expect((await fetchApp("/ping/doesnotexistdoesnotexist")).status).toBe(404);
    expect((await fetchApp("/ping/bad!slug")).status).toBe(404);
    const ev = (await (await api(`/monitors/${m.id}/events?limit=10`)).json()) as { events: { type: string; detail: string | null; exitCode: number | null }[] };
    expect(ev.events.map((e) => e.type)).toEqual(["fail", "fail", "ping", "start", "ping"]);
    expect(ev.events[1]).toMatchObject({ exitCode: 2, detail: "exit 2: disk full" });
    const mon = (await (await api(`/monitors/${m.id}`)).json()) as { status: string };
    expect(mon.status).toBe("down");
    const svg = await fetchApp(`/badge/${m.badgeId}.svg`);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(await svg.text()).toContain("nightly-backup: down");
    expect(await (await fetchApp(`/badge/${m.badgeId}.json?label=backup`)).json()).toEqual({ schemaVersion: 1, label: "backup", message: "down", color: "critical" });
    expect((await fetchApp("/badge/doesnotexist1.svg")).status).toBe(404);
    const opt = await fetchApp(`/ping/${m.slug}`, { method: "OPTIONS" });
    expect(opt.status).toBe(204);
  });
  it("validation errors are problem JSON with field details", async () => {
    const r = await api("/monitors", { method: "POST", json: { kind: "heartbeat", name: "", schedule: { kind: "cron", cron: "nope" } } });
    expect(r.status).toBe(400);
    const p = (await r.json()) as { code: string; errors: { path: string }[] };
    expect(p.code).toBe("invalid");
    expect(p.errors.map((e) => e.path)).toEqual(expect.arrayContaining(["name", "schedule.cron"]));
    expect((await api("/monitors", { method: "POST", body: "{not json", headers: { "content-type": "application/json" } })).status).toBe(400);
    expect((await api("/monitors", { method: "POST", body: "x".repeat(600_000), headers: { "content-type": "application/json" } })).status).toBe(413);
  });
  it("update, pause, resume, rotate, delete, run job", async () => {
    const m = (await (await api("/monitors", { method: "POST", json: hb })).json()) as { id: string; slug: string };
    const u = (await (await api(`/monitors/${m.id}`, { method: "PATCH", json: { name: "renamed", tags: ["prod"] } })).json()) as { name: string };
    expect(u.name).toBe("renamed");
    expect(((await (await api("/monitors?tag=prod")).json()) as unknown[]).length).toBe(1);
    expect(((await (await api(`/monitors/${m.id}/pause`, { method: "POST" })).json()) as { status: string }).status).toBe("paused");
    expect(((await (await api(`/monitors/${m.id}/resume`, { method: "POST" })).json()) as { status: string }).status).toBe("new");
    const rot = (await (await api(`/monitors/${m.id}/rotate-key`, { method: "POST" })).json()) as { slug: string };
    expect(rot.slug).not.toBe(m.slug);
    expect((await api(`/monitors/${m.id}/run`, { method: "POST" })).status).toBe(400);
    expect((await api(`/monitors/${m.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await api(`/monitors/${m.id}`)).status).toBe(404);
  });
  it("jobs targeting private addresses or this instance are rejected", async () => {
    const r = await api("/monitors", { method: "POST", json: { kind: "job", name: "j", schedule: { kind: "period", periodSec: 600 }, job: { url: "http://127.0.0.1:8787/x" } } });
    expect(r.status).toBe(400);
    const self = await api("/monitors", { method: "POST", json: { kind: "job", name: "j", schedule: { kind: "period", periodSec: 600 }, job: { url: `${BASE}/ping/abc` } } });
    expect(((await self.json()) as { detail: string }).detail).toMatch(/cannot be targeted/);
  });
});

describe("channels, settings, data", () => {
  it("channels mask secrets", async () => {
    const r = await api("/channels", { method: "POST", json: { kind: "slack", name: "ops", config: { webhookUrl: "https://hooks.slack.com/services/T0/B0/SECRETSECRET" } } });
    expect(r.status).toBe(201);
    const list = await (await api("/channels")).text();
    expect(list).not.toContain("SECRETSECRET");
  });
  it("signing secret reveal/rotate; settings update", async () => {
    const a = (await (await api("/settings/signing-secret/reveal", { method: "POST" })).json()) as { secret: string };
    expect(a.secret).toMatch(/^whsec_/);
    const s = (await (await api("/settings", { method: "PATCH", json: { instanceName: "acme", historyMode: "changes" } })).json()) as { instanceName: string };
    expect(s.instanceName).toBe("acme");
  });
  it("export (secrets need admin) and import", async () => {
    await api("/monitors", { method: "POST", json: hb });
    const ro = (await (await api("/tokens", { method: "POST", json: { name: "ro", scopes: ["read"] } })).json()) as { token: string };
    expect((await api("/export?secrets=true", { token: ro.token })).status).toBe(403);
    const exp = await api("/export");
    expect(exp.headers.get("content-disposition")).toMatch(/cronlatch-export-/);
    const data = (await exp.json()) as { monitors: unknown[] };
    expect(data.monitors.length).toBeGreaterThan(0);
    const imp = await api("/import", { method: "POST", json: data });
    expect(((await imp.json()) as { monitors: number }).monitors).toBe(data.monitors.length);
  });
  it("cron preview", async () => {
    const r = (await (await api("/tools/cron-preview?cron=0%209%20*%20*%201-5&tz=Asia/Kolkata&n=3")).json()) as { valid: boolean; runs: string[] };
    expect(r.valid).toBe(true);
    expect(r.runs).toHaveLength(3);
    expect(r.runs[0]).toMatch(/T03:30:00.000Z$/);
    const bad = (await (await api("/tools/cron-preview?cron=bogus")).json()) as { valid: boolean; error: string };
    expect(bad.valid).toBe(false);
  });
  it("OpenAPI document describes the API", async () => {
    const doc = (await (await api("/openapi.json", { token: null })).json()) as { openapi: string; paths: Record<string, Record<string, { requestBody?: unknown; "x-required-scope"?: string }>> };
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths).length).toBeGreaterThan(25);
    expect(doc.paths["/monitors"]!.post!.requestBody).toBeTruthy();
    expect(doc.paths["/tokens"]!.get!["x-required-scope"]).toBe("admin");
  });
});
