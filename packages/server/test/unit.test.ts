import { describe, expect, it } from "vitest";
import { createSession, deriveSessionSecret, sameOrigin, verifySession } from "../src/auth";
import { badgeJson, badgeSvg } from "../src/badge";
import { createApp } from "../src/app";

describe("sessions", () => {
  it("round-trip, expiry and tampering", async () => {
    const secret = await deriveSessionSecret("admin-token-xxxxxxxxxxxxxxxxxx");
    const now = Date.UTC(2026, 11, 4);
    const s = await createSession(secret, now);
    expect(await verifySession(secret, s.value, now + 1000)).toBe(true);
    expect(await verifySession(secret, s.value, s.expiresAt + 1)).toBe(false);
    expect(await verifySession(secret, s.value.replace(/.$/, (c) => (c === "A" ? "B" : "A")), now)).toBe(false);
    expect(await verifySession(await deriveSessionSecret("other-admin-token-xxxxxxxxxxxx"), s.value, now)).toBe(false);
    expect(await verifySession(secret, undefined)).toBe(false);
    expect(await verifySession(secret, "garbage")).toBe(false);
  });
  it("same-origin check uses Origin, then Sec-Fetch-Site", () => {
    const r = (h: Record<string, string>) => new Request("https://c.example/api/v1/x", { method: "POST", headers: h });
    expect(sameOrigin(r({ origin: "https://c.example" }))).toBe(true);
    expect(sameOrigin(r({ origin: "https://evil.example" }))).toBe(false);
    expect(sameOrigin(r({ "sec-fetch-site": "same-origin" }))).toBe(true);
    expect(sameOrigin(r({ "sec-fetch-site": "cross-site" }))).toBe(false);
    expect(sameOrigin(r({}))).toBe(false);
  });
});

describe("badges", () => {
  it("renders escaped SVG and shields JSON", () => {
    const svg = badgeSvg('<script>"x"</script>', "up");
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;");
    expect(svg).toContain("#16a34a");
    expect(badgeJson("db", "down")).toEqual({ schemaVersion: 1, label: "db", message: "down", color: "critical" });
  });
});

describe("host extension points", () => {
  it("merges host-provided meta fields without letting them override core fields", async () => {
    const app = createApp({
      version: "9.9.9", mode: "custom", tenant: () => null,
      meta: (_c, authed) => ({ nav: [{ label: "Account", href: "/account" }], banner: { text: `authed=${authed}` }, version: "spoofed", loginUrl: "/signin" }),
    });
    const r = await app.request("https://h.example/api/v1/meta");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      nav: [{ label: "Account", href: "/account" }], banner: { text: "authed=false" }, loginUrl: "/signin",
      name: "cronlatch", version: "9.9.9", mode: "custom", authenticated: false, login: "external",
    });
  });
  it("lets hosts choose public ping and badge URLs", async () => {
    const m = { id: "mon_1", kind: "heartbeat", slug: "s".repeat(22), badgeId: "b".repeat(16), name: "x" };
    const engine = { listMonitors: async () => ({ ok: true, data: [m] }) } as unknown as import("@cronlatch/core").EngineClient;
    const base = { version: "1", mode: "custom", tenant: () => engine, authenticate: async () => ({ kind: "token" as const, id: "t", scopes: ["read" as const] }) };
    const plain = await (await createApp(base).request("https://h.example/api/v1/monitors")).json() as Record<string, string>[];
    expect(plain[0]).toMatchObject({ pingUrl: `https://h.example/ping/${m.slug}`, badgeUrl: `https://h.example/badge/${m.badgeId}.svg` });
    const hosted = createApp({ ...base, publicUrls: (_c, x) => ({ pingUrl: `https://ping.example/t1/${x.slug}`, badgeUrl: `https://ping.example/badge/t1/${x.badgeId}.svg` }) });
    const out = await (await hosted.request("https://h.example/api/v1/monitors")).json() as Record<string, string>[];
    expect(out[0]).toMatchObject({ pingUrl: `https://ping.example/t1/${m.slug}`, badgeUrl: `https://ping.example/badge/t1/${m.badgeId}.svg` });
  });
});
