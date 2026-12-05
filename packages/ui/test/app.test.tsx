import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app";
import { ErrorBoundary, FatalScreen } from "../src/components";

type Handler = (init: RequestInit & { url: string }) => unknown;
let routes: Record<string, Handler>;
let calls: { method: string; url: string; body: unknown }[];

const meta = (authenticated: boolean, extra: Record<string, unknown> = {}) => ({
  name: "cronlatch", version: "0.1.0", mode: "selfhost", authenticated, login: "admin-token", scopes: ["read", "write", "admin"],
  settings: { instanceName: "cronlatch", historyMode: "full", signingSecretSet: true, emailConfigured: false, emailProvider: null },
  usage: { period: "2026-12", pings: 0, runs: 0, monitors: 0, jobs: 0, channels: 0, limits: { maxMonitors: 1000, maxJobs: 1000, minIntervalSec: 60, retentionDays: 30 } },
  ...extra,
});

beforeEach(() => {
  calls = [];
  routes = {};
  history.replaceState(null, "", "/");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const h = routes[`${method} ${url.split("?")[0]}`];
    if (!h) return new Response(JSON.stringify({ title: "Not found", status: 404, code: "not_found", detail: `no mock for ${method} ${url}` }), { status: 404 });
    const out = h({ ...init, url });
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("dashboard", () => {
  it("signs in with the admin token and shows onboarding for an empty instance", async () => {
    let authed = false;
    routes["GET /api/v1/meta"] = () => meta(authed);
    routes["POST /auth/login"] = (i) => {
      const { token } = JSON.parse(String(i.body));
      if (token !== "right-token") return new Response(JSON.stringify({ title: "Unauthorized", status: 401, code: "unauthorized", detail: "wrong admin token" }), { status: 401 });
      authed = true;
      return { ok: true, expiresAt: 0 };
    };
    routes["GET /api/v1/monitors"] = () => [];
    render(<App />);
    const input = await screen.findByLabelText("Admin token");
    fireEvent.input(input, { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "wrong admin token");
    fireEvent.input(input, { target: { value: "right-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Create your first monitor")).toBeTruthy();
    expect(calls.filter((c) => c.url === "/auth/login").map((c) => c.body)).toEqual([{ token: "wrong" }, { token: "right-token" }]);
  });

  it("lists monitors with problems first and filters by status", async () => {
    routes["GET /api/v1/meta"] = () => meta(true);
    const base = { kind: "heartbeat", description: "", tags: [], slug: "s", badgeId: "b", schedule: { kind: "period", periodSec: 3600 }, scheduleText: "every 1 hour", graceSec: 60, suspendedReason: null, lastPingAt: null, lastStartAt: null, lastDurationMs: null, lastResult: null, nextDueAt: null, consecutiveFailures: 0, openIncidentId: null, retryAt: null, job: null, heartbeat: null, alert: { failureThreshold: 1, notifyRecovery: true, remindEveryMin: 0 }, channelIds: [], usage: { period: null, pings: 0, runs: 0 }, createdAt: 0, updatedAt: 0, pingUrl: null, badgeUrl: "" };
    routes["GET /api/v1/monitors"] = () => [
      { ...base, id: "m1", name: "Healthy backup", status: "up" },
      { ...base, id: "m2", name: "Broken import", status: "down", lastResult: "HTTP 500" },
    ];
    render(<App />);
    await screen.findByText("Broken import");
    const names = [...document.querySelectorAll("tbody tr a.strong")].map((a) => a.textContent);
    expect(names).toEqual(["Broken import", "Healthy backup"]);
    expect(screen.getByText("1 need attention")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Up/ }));
    await waitFor(() => expect([...document.querySelectorAll("tbody tr a.strong")].map((a) => a.textContent)).toEqual(["Healthy backup"]));
    expect(location.search).toBe("?status=up");
  });

  it("shows host-provided navigation, banner and limit help without host-specific code", async () => {
    routes["GET /api/v1/meta"] = () => meta(true, { nav: [{ label: "Account", href: "/account" }], banner: { text: "Scheduled upgrade tonight", tone: "warn" }, limitHelp: { label: "See options", href: "/account" } });
    routes["GET /api/v1/monitors"] = () => [];
    routes["GET /api/v1/channels"] = () => [];
    routes["POST /api/v1/monitors"] = () => new Response(JSON.stringify({ title: "Forbidden", status: 403, code: "limit_exceeded", detail: "monitor limit reached (3)" }), { status: 403 });
    history.replaceState(null, "", "/monitors/new?kind=heartbeat");
    render(<App />);
    expect(await screen.findByText("Scheduled upgrade tonight")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Account" }).getAttribute("href")).toBe("/account");
    fireEvent.input(await screen.findByLabelText("Name"), { target: { value: "Backups" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Create monitor" })[0]!);
    expect(await screen.findByText("Limit reached")).toBeTruthy();
    expect(screen.getByText("monitor limit reached (3)")).toBeTruthy();
    expect(screen.getByRole("link", { name: "See options" })).toBeTruthy();
    const post = calls.find((c) => c.method === "POST" && c.url === "/api/v1/monitors")!;
    expect(post.body).toMatchObject({ kind: "heartbeat", name: "Backups", schedule: { kind: "period", periodSec: 86400 } });
  });

  it("returns to the sign-in screen when the session expires", async () => {
    routes["GET /api/v1/meta"] = () => meta(true);
    routes["GET /api/v1/monitors"] = () => new Response(JSON.stringify({ title: "Unauthorized", status: 401, code: "unauthorized", detail: "missing or invalid credentials" }), { status: 401 });
    render(<App />);
    expect(await screen.findByLabelText("Admin token")).toBeTruthy();
  });

  it("shows a configuration error instead of a blank page when the instance is not set up", async () => {
    routes["GET /api/v1/meta"] = () => new Response(
      "cronlatch is not configured: set the ADMIN_TOKEN secret (at least 24 characters)\nSee https://github.com/koushikromel/cronlatch/blob/main/docs/self-hosting.md\n",
      { status: 500, headers: { "content-type": "text/plain" } },
    );
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/cronlatch is not configured/);
    expect(alert.textContent).toMatch(/ADMIN_TOKEN secret \(at least 24 characters\)/);
    expect(alert.textContent).not.toMatch(/See https:\/\/github\.com/);
    const docs = screen.getByRole("link", { name: /self-hosting docs/i });
    expect(docs.getAttribute("href")).toBe("https://github.com/koushikromel/cronlatch/blob/main/docs/self-hosting.md");
    expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
  });

  it("shows a reachability error when the API cannot be contacted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    render(<App />);
    expect(await screen.findByRole("heading", { name: /can't reach the server/i })).toBeTruthy();
    expect(screen.getByRole("link", { name: /self-hosting docs/i })).toBeTruthy();
  });

  it("catches a render crash in an error boundary instead of going blank", () => {
    function Boom(): never { throw new Error("boom from render"); }
    render(<ErrorBoundary fallback={(error, reset) => <FatalScreen error={error} onRetry={reset} />}><Boom /></ErrorBoundary>);
    expect(screen.getByRole("alert").textContent).toMatch(/boom from render/);
    expect(screen.getByRole("heading", { name: /the dashboard failed to load/i })).toBeTruthy();
  });
});
