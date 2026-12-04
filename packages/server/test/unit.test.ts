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
});
