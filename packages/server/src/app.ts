// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  ChannelCreateSchema, ChannelUpdateSchema, cronError, explainCron, MaintenanceCreateSchema, MonitorCreateSchema, MonitorUpdateSchema,
  nextRuns, SettingsUpdateSchema, SLUG_RE, timingSafeEqual, TokenCreateSchema, type EngineClient, type InvokeResult, type MonitorView, type Signal,
} from "@cronlatch/core";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { authenticateSelfHost, createSession, sameOrigin, SESSION_COOKIE, SESSION_TTL_MS, type Principal, type ServerScope } from "./auth";
import { badgeJson, badgeSvg } from "./badge";
import { buildOpenApi, type RouteDoc } from "./openapi";
import { problem } from "./problem";
import { z } from "zod";

export interface ServerOptions {
  version: string;
  mode: string;
  /** Engine for this request (self-host: the single Durable Object). Return null for unknown tenants. */
  tenant(c: Context): EngineClient | null | Promise<EngineClient | null>;
  /** Override authentication (hosts). Defaults to self-host auth with the admin token. */
  authenticate?(c: Context, engine: EngineClient): Promise<Principal | null>;
  adminToken?: string;
  sessionSecret?: string;
  /** Allow a host to add routes before the fallbacks. */
  extend?(app: Hono<AppEnv>): void;
  /**
   * Extra fields merged into GET /api/v1/meta, read by the dashboard. Recognised keys:
   * `nav` ({label, href}[]) extra navigation links, `banner` ({text, href?, tone?}) a notice,
   * `limitHelp` ({label, href}) shown next to limit errors, `loginUrl` where to send signed-out users, `sourceUrl` the source for the running version (AGPL §13).
   */
  meta?(c: Context, authenticated: boolean): Record<string, unknown> | Promise<Record<string, unknown>>;
  /**
   * Public URLs shown for a monitor. Defaults to `<request origin>/ping/<slug>` and
   * `<request origin>/badge/<badgeId>.svg`; hosts that route pings differently override them.
   */
  publicUrls?(c: Context, m: { slug: string; badgeId: string }): { pingUrl: string; badgeUrl: string };
}

export type AppEnv = { Variables: { engine: EngineClient; principal: Principal } };

const MAX_PING_BODY = 10 * 1024;
const MAX_JSON_BODY = 512 * 1024;
const LOGIN_BUCKET = new Map<string, { n: number; reset: number }>();

function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    c.header("x-frame-options", "DENY");
  };
}

async function unwrap<T>(c: Context, p: Promise<InvokeResult<T>>, map?: (d: T) => unknown, status = 200) {
  const r = await p;
  if (!r.ok) return problem(c, r.error.code, r.error.message, r.error.details ? { errors: r.error.details } : {});
  return c.json(map ? map(r.data) : r.data, status as 200);
}

async function readJson(c: Context): Promise<unknown> {
  const len = Number(c.req.header("content-length") ?? "0");
  if (len > MAX_JSON_BODY) throw Object.assign(new Error("payload too large"), { status: 413 });
  const text = await c.req.text();
  if (text.length > MAX_JSON_BODY) throw Object.assign(new Error("payload too large"), { status: 413 });
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw Object.assign(new Error("body is not valid JSON"), { status: 400 }); }
}

export function createApp(opts: ServerOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const docs: RouteDoc[] = [];
  app.use("*", securityHeaders());

  app.onError((err, c) => {
    const status = (err as { status?: number }).status;
    if (status === 413) return problem(c, "invalid", err.message, {}, 413);
    if (status === 400) return problem(c, "invalid", err.message);
    console.error("unhandled", err);
    return problem(c, "internal", "internal error");
  });

  app.get("/healthz", (c) => c.json({ ok: true, version: opts.version }));

  // ───────── pings (hot path: no schema validation, no JSON) ─────────
  const pingHandler = (kind: "success" | "start" | "fail" | "code") => async (c: Context) => {
    const slug = c.req.param("slug")!;
    const cors = { "access-control-allow-origin": "*", "cache-control": "no-store" };
    if (!SLUG_RE.test(slug)) return c.text("not found", 404, cors);
    let signal: Signal;
    if (kind === "code") {
      const code = Number(c.req.param("code"));
      if (!Number.isInteger(code) || code < 0 || code > 255) return c.text("exit code must be 0-255", 400, cors);
      signal = code === 0 ? { type: "success" } : { type: "fail", exitCode: code };
    } else signal = kind === "fail" ? { type: "fail" } : { type: kind };
    let body: string | null = null;
    if (c.req.method === "POST") {
      const raw = await c.req.raw.text();
      body = raw.slice(0, MAX_PING_BODY) || null;
    }
    const engine = await opts.tenant(c);
    if (!engine) return c.text("not found", 404, cors);
    const r = await engine.ping(slug, signal, body);
    if (r.status === "ok") return c.text("OK", 200, cors);
    if (r.status === "rate_limited") return c.text(r.message, 429, { ...cors, "retry-after": "60" });
    if (r.status === "suspended") return c.text(r.message, 403, cors);
    return c.text("not found", 404, cors);
  };
  for (const m of ["GET", "POST", "HEAD"] as const) {
    app.on(m, "/ping/:slug", pingHandler("success"));
    app.on(m, "/ping/:slug/start", pingHandler("start"));
    app.on(m, "/ping/:slug/fail", pingHandler("fail"));
    app.on(m, "/ping/:slug/:code{[0-9]{1,3}}", pingHandler("code"));
  }
  app.options("/ping/*", (c) => c.body(null, 204, { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, HEAD", "access-control-max-age": "86400" }));

  // ───────── badges ─────────
  app.get("/badge/:file{[0-9A-Za-z]{8,64}\\.(svg|json)}", async (c) => {
    const [id, ext] = c.req.param("file").split(".") as [string, string];
    const engine = await opts.tenant(c);
    const r = engine ? await engine.getBadge(id) : null;
    const label = c.req.query("label") ?? (r?.ok ? r.data?.name : undefined);
    const status = r?.ok && r.data ? r.data.status : "unknown";
    const headers = { "cache-control": "public, max-age=60", "access-control-allow-origin": "*" };
    if (!r?.ok || !r.data) {
      return ext === "svg" ? c.body(badgeSvg("cronlatch", "not found"), 404, { ...headers, "content-type": "image/svg+xml" }) : c.json(badgeJson("cronlatch", "not found"), 404, headers);
    }
    return ext === "svg"
      ? c.body(badgeSvg(String(label), status), 200, { ...headers, "content-type": "image/svg+xml" })
      : c.json(badgeJson(String(label), status), 200, headers);
  });

  // ───────── dashboard session auth (self-host) ─────────
  app.post("/auth/login", async (c) => {
    if (!opts.adminToken || !opts.sessionSecret) return problem(c, "not_found", "login is not available on this server");
    if (!sameOrigin(c.req.raw)) return problem(c, "forbidden", "cross-origin login rejected");
    const ip = c.req.header("cf-connecting-ip") ?? "local";
    const now = Date.now();
    const b = LOGIN_BUCKET.get(ip) ?? { n: 0, reset: now + 15 * 60_000 };
    if (b.reset < now) { b.n = 0; b.reset = now + 15 * 60_000; }
    if (b.n >= 10) return problem(c, "rate_limited", "too many login attempts; try again later", {}, 429);
    const body = (await readJson(c)) as { token?: unknown };
    if (typeof body.token !== "string" || !timingSafeEqual(body.token.trim(), opts.adminToken)) {
      b.n++;
      LOGIN_BUCKET.set(ip, b);
      return problem(c, "unauthorized", "wrong admin token", {}, 401);
    }
    LOGIN_BUCKET.delete(ip);
    const s = await createSession(opts.sessionSecret);
    setCookie(c, SESSION_COOKIE, s.value, { httpOnly: true, secure: new URL(c.req.url).protocol === "https:", sameSite: "Lax", path: "/", maxAge: SESSION_TTL_MS / 1000 });
    return c.json({ ok: true, expiresAt: s.expiresAt });
  });
  app.post("/auth/logout", (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  // ───────── API ─────────
  const api = new Hono<AppEnv>();
  api.use("*", async (c, next) => {
    c.header("cache-control", "no-store");
    const isMeta = c.req.path.endsWith("/meta");
    if (c.req.path.endsWith("/openapi.json") || (isMeta && !c.req.header("authorization") && !getCookie(c, SESSION_COOKIE))) return next();
    const engine = await opts.tenant(c);
    if (!engine) return isMeta ? next() : problem(c, "not_found", "not found");
    const principal = opts.authenticate
      ? await opts.authenticate(c, engine)
      : await authenticateSelfHost(c.req.raw, getCookie(c, SESSION_COOKIE), engine, { adminToken: opts.adminToken ?? "", sessionSecret: opts.sessionSecret ?? "" });
    if (!principal) return isMeta ? next() : problem(c, "unauthorized", "missing or invalid credentials", {}, 401);
    if (principal.kind === "session" && c.req.method !== "GET" && c.req.method !== "HEAD" && !sameOrigin(c.req.raw))
      return problem(c, "forbidden", "cross-origin request rejected");
    c.set("engine", engine);
    c.set("principal", principal);
    return next();
  });

  const need = (scope: ServerScope): MiddlewareHandler<AppEnv> => async (c, next) => {
    if (!c.get("principal")?.scopes.includes(scope)) return problem(c, "forbidden", `this action needs the '${scope}' scope`);
    return next();
  };
  const doc = (d: RouteDoc) => { docs.push(d); return need(d.scope === "public" ? "read" : d.scope); };
  const origin = (c: Context) => new URL(c.req.url).origin;
  const urls = (c: Context, m: MonitorView) => opts.publicUrls?.(c, m) ?? { pingUrl: `${origin(c)}/ping/${m.slug}`, badgeUrl: `${origin(c)}/badge/${m.badgeId}.svg` };
  const decorate = (c: Context) => (m: MonitorView) => {
    const u = urls(c, m);
    return { ...m, pingUrl: m.kind === "heartbeat" ? u.pingUrl : null, badgeUrl: u.badgeUrl };
  };
  const E = (c: Context<AppEnv>) => c.get("engine");
  const int = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : undefined);

  api.get("/meta", async (c) => {
    const base = { name: "cronlatch", version: opts.version, mode: opts.mode };
    const engine = c.get("engine");
    const extra = (await opts.meta?.(c, !!engine)) ?? {};
    if (!engine) return c.json({ ...extra, ...base, authenticated: false, login: opts.adminToken ? "admin-token" : "external" });
    const [settings, usage] = await Promise.all([engine.getSettings(), engine.getUsage()]);
    return c.json({ ...extra, ...base, authenticated: true, scopes: c.get("principal").scopes, settings: settings.ok ? settings.data : null, usage: usage.ok ? usage.data : null });
  });
  docs.push({ method: "get", path: "/meta", summary: "Server version, mode, and (when authenticated) settings, usage and limits", tag: "meta", scope: "public" });

  api.get("/summary", doc({ method: "get", path: "/summary", summary: "Monitor counts by status", tag: "monitors", scope: "read" }), (c) => unwrap(c, E(c).getSummary()));

  api.get("/monitors", doc({ method: "get", path: "/monitors", summary: "List monitors", tag: "monitors", scope: "read", query: { tag: { type: "string", description: "Filter by tag" }, kind: { type: "string", description: "heartbeat or job" } } }),
    (c) => unwrap(c, E(c).listMonitors({ tag: c.req.query("tag"), kind: c.req.query("kind") as "heartbeat" | "job" | undefined }), (l) => l.map(decorate(c))));
  api.post("/monitors", doc({ method: "post", path: "/monitors", summary: "Create a monitor (heartbeat or job)", tag: "monitors", scope: "write", body: MonitorCreateSchema }),
    async (c) => unwrap(c, E(c).createMonitor(await readJson(c)), decorate(c), 201));
  api.get("/monitors/:id", doc({ method: "get", path: "/monitors/{id}", summary: "Get a monitor", tag: "monitors", scope: "read" }), (c) => unwrap(c, E(c).getMonitor(c.req.param("id")), decorate(c)));
  api.patch("/monitors/:id", doc({ method: "patch", path: "/monitors/{id}", summary: "Update a monitor", tag: "monitors", scope: "write", body: MonitorUpdateSchema }),
    async (c) => unwrap(c, E(c).updateMonitor(c.req.param("id"), await readJson(c)), decorate(c)));
  api.delete("/monitors/:id", doc({ method: "delete", path: "/monitors/{id}", summary: "Delete a monitor", tag: "monitors", scope: "write" }), (c) => unwrap(c, E(c).deleteMonitor(c.req.param("id"))));
  api.post("/monitors/:id/pause", doc({ method: "post", path: "/monitors/{id}/pause", summary: "Pause a monitor", tag: "monitors", scope: "write" }), (c) => unwrap(c, E(c).pauseMonitor(c.req.param("id")), decorate(c)));
  api.post("/monitors/:id/resume", doc({ method: "post", path: "/monitors/{id}/resume", summary: "Resume a monitor", tag: "monitors", scope: "write" }), (c) => unwrap(c, E(c).resumeMonitor(c.req.param("id")), decorate(c)));
  api.post("/monitors/:id/run", doc({ method: "post", path: "/monitors/{id}/run", summary: "Run a job now", tag: "monitors", scope: "write" }), (c) => unwrap(c, E(c).runNow(c.req.param("id"))));
  api.post("/monitors/:id/rotate-key", doc({ method: "post", path: "/monitors/{id}/rotate-key", summary: "Issue a new ping URL (the old one stops working)", tag: "monitors", scope: "write" }), (c) => unwrap(c, E(c).rotateSlug(c.req.param("id")), decorate(c)));
  api.get("/monitors/:id/events", doc({ method: "get", path: "/monitors/{id}/events", summary: "Ping and run history, newest first", tag: "monitors", scope: "read", query: { before: { type: "integer", description: "Cursor: return events older than this timestamp (ms)" }, limit: { type: "integer", description: "1-200, default 50" } } }),
    (c) => unwrap(c, E(c).listEvents(c.req.param("id"), { before: int(c.req.query("before")), limit: int(c.req.query("limit")) })));
  api.get("/monitors/:id/incidents", doc({ method: "get", path: "/monitors/{id}/incidents", summary: "Incidents for a monitor", tag: "monitors", scope: "read" }), (c) => unwrap(c, E(c).listIncidents({ monitorId: c.req.param("id") })));
  api.get("/monitors/:id/alerts", doc({ method: "get", path: "/monitors/{id}/alerts", summary: "Alert deliveries for a monitor", tag: "alerts", scope: "read" }), (c) => unwrap(c, E(c).listAlerts({ monitorId: c.req.param("id") })));

  api.get("/events/recent", doc({ method: "get", path: "/events/recent", summary: "Recent activity across monitors", tag: "monitors", scope: "read" }), (c) => unwrap(c, E(c).listRecentEvents(int(c.req.query("limit")) ?? 50)));
  api.get("/incidents", doc({ method: "get", path: "/incidents", summary: "Incidents, newest first", tag: "monitors", scope: "read", query: { open: { type: "boolean", description: "Only open incidents" } } }),
    (c) => unwrap(c, E(c).listIncidents({ open: c.req.query("open") === "true", limit: int(c.req.query("limit")) })));

  api.get("/channels", doc({ method: "get", path: "/channels", summary: "List alert channels (secrets masked)", tag: "channels", scope: "read" }), (c) => unwrap(c, E(c).listChannels()));
  api.post("/channels", doc({ method: "post", path: "/channels", summary: "Create an alert channel", tag: "channels", scope: "write", body: ChannelCreateSchema }), async (c) => unwrap(c, E(c).createChannel(await readJson(c)), undefined, 201));
  api.patch("/channels/:id", doc({ method: "patch", path: "/channels/{id}", summary: "Update a channel", tag: "channels", scope: "write", body: ChannelUpdateSchema }), async (c) => unwrap(c, E(c).updateChannel(c.req.param("id"), await readJson(c))));
  api.delete("/channels/:id", doc({ method: "delete", path: "/channels/{id}", summary: "Delete a channel", tag: "channels", scope: "write" }), (c) => unwrap(c, E(c).deleteChannel(c.req.param("id"))));
  api.post("/channels/:id/test", doc({ method: "post", path: "/channels/{id}/test", summary: "Send a test alert", tag: "channels", scope: "write" }), (c) => unwrap(c, E(c).testChannel(c.req.param("id"))));
  api.get("/alerts", doc({ method: "get", path: "/alerts", summary: "Alert delivery log", tag: "alerts", scope: "read" }), (c) => unwrap(c, E(c).listAlerts({ limit: int(c.req.query("limit")) })));

  api.get("/maintenance", doc({ method: "get", path: "/maintenance", summary: "Maintenance windows", tag: "maintenance", scope: "read" }), (c) => unwrap(c, E(c).listMaintenance()));
  api.post("/maintenance", doc({ method: "post", path: "/maintenance", summary: "Create a maintenance window (alerts are suppressed)", tag: "maintenance", scope: "write", body: MaintenanceCreateSchema }), async (c) => unwrap(c, E(c).createMaintenance(await readJson(c)), undefined, 201));
  api.delete("/maintenance/:id", doc({ method: "delete", path: "/maintenance/{id}", summary: "Delete a maintenance window", tag: "maintenance", scope: "write" }), (c) => unwrap(c, E(c).deleteMaintenance(c.req.param("id"))));

  api.get("/tokens", doc({ method: "get", path: "/tokens", summary: "List API tokens", tag: "tokens", scope: "admin" }), (c) => unwrap(c, E(c).listTokens()));
  api.post("/tokens", doc({ method: "post", path: "/tokens", summary: "Create an API token (shown once)", tag: "tokens", scope: "admin", body: TokenCreateSchema }), async (c) => unwrap(c, E(c).createToken(await readJson(c)), undefined, 201));
  api.delete("/tokens/:id", doc({ method: "delete", path: "/tokens/{id}", summary: "Revoke an API token", tag: "tokens", scope: "admin" }), (c) => unwrap(c, E(c).deleteToken(c.req.param("id"))));

  api.get("/settings", doc({ method: "get", path: "/settings", summary: "Instance settings", tag: "settings", scope: "read" }), (c) => unwrap(c, E(c).getSettings()));
  api.patch("/settings", doc({ method: "patch", path: "/settings", summary: "Update settings", tag: "settings", scope: "admin", body: SettingsUpdateSchema }), async (c) => unwrap(c, E(c).updateSettings(await readJson(c))));
  api.post("/settings/signing-secret/reveal", doc({ method: "post", path: "/settings/signing-secret/reveal", summary: "Reveal the request-signing secret", tag: "settings", scope: "admin" }), (c) => unwrap(c, E(c).revealSigningSecret()));
  api.post("/settings/signing-secret/rotate", doc({ method: "post", path: "/settings/signing-secret/rotate", summary: "Rotate the request-signing secret", tag: "settings", scope: "admin" }), (c) => unwrap(c, E(c).rotateSigningSecret()));
  api.get("/usage", doc({ method: "get", path: "/usage", summary: "Usage this month and limits", tag: "settings", scope: "read" }), (c) => unwrap(c, E(c).getUsage()));

  api.get("/export", doc({ method: "get", path: "/export", summary: "Export monitors and channels as JSON", tag: "data", scope: "read", query: { secrets: { type: "boolean", description: "Include secret values (admin only)" } } }), async (c) => {
    const secrets = c.req.query("secrets") === "true";
    if (secrets && !c.get("principal").scopes.includes("admin")) return problem(c, "forbidden", "exporting secrets needs the 'admin' scope");
    const r = await E(c).exportData({ includeSecrets: secrets });
    if (!r.ok) return problem(c, r.error.code, r.error.message);
    return c.json(r.data, 200, { "content-disposition": `attachment; filename="cronlatch-export-${new Date().toISOString().slice(0, 10)}.json"` });
  });
  api.post("/import", doc({ method: "post", path: "/import", summary: "Import an export file", tag: "data", scope: "write", query: { keepSlugs: { type: "boolean", description: "Keep ping URLs from the export when free" } } }),
    async (c) => unwrap(c, E(c).importData(await readJson(c), { keepSlugs: c.req.query("keepSlugs") === "true" })));

  const CronPreview = z.object({ cron: z.string().max(120), tz: z.string().max(64).default("UTC"), n: z.coerce.number().int().min(1).max(20).default(5) });
  api.get("/tools/cron-preview", doc({ method: "get", path: "/tools/cron-preview", summary: "Validate a cron expression and list the next runs", tag: "tools", scope: "read", query: { cron: { type: "string", description: "5-field cron" }, tz: { type: "string", description: "IANA timezone" }, n: { type: "integer", description: "How many runs (1-20)" } } }), (c) => {
    const q = CronPreview.safeParse(c.req.query());
    if (!q.success) return problem(c, "invalid", q.error.issues.map((i) => i.message).join("; "));
    const err = cronError(q.data.cron, q.data.tz);
    if (err) return c.json({ valid: false, error: err, description: null, runs: [] });
    return c.json({ valid: true, error: null, description: explainCron(q.data.cron), runs: nextRuns({ kind: "cron", cron: q.data.cron, tz: q.data.tz }, Date.now(), q.data.n).map((t) => new Date(t).toISOString()) });
  });

  api.get("/openapi.json", (c) => c.json(buildOpenApi(docs, opts.version)));

  opts.extend?.(app);
  app.route("/api/v1", api);
  app.all("/api/*", (c) => problem(c, "not_found", "no such endpoint"));
  return app;
}
