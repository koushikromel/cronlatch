// SPDX-License-Identifier: AGPL-3.0-or-later
import { CronlatchDO, engineClient, VERSION, type CoreEnv } from "@cronlatch/core";
import { createApp, deriveSessionSecret } from "@cronlatch/server";

export { CronlatchDO };

const SELF_HOSTING_DOCS = "https://github.com/koushikromel/cronlatch/blob/main/docs/self-hosting.md";

export interface Env extends CoreEnv {
  CRONLATCH: DurableObjectNamespace<CronlatchDO>;
  ADMIN_TOKEN?: string;
  SESSION_SECRET?: string;
  ASSETS?: Fetcher;
}

let cached: { key: string; app: ReturnType<typeof createApp> } | null = null;

async function appFor(env: Env) {
  const key = `${env.ADMIN_TOKEN}|${env.SESSION_SECRET ?? ""}`;
  if (cached?.key === key) return cached.app;
  const app = createApp({
    version: VERSION,
    mode: "selfhost",
    adminToken: env.ADMIN_TOKEN!,
    sessionSecret: env.SESSION_SECRET || (await deriveSessionSecret(env.ADMIN_TOKEN!)),
    tenant: () => engineClient(env.CRONLATCH.get(env.CRONLATCH.idFromName("main"))),
  });
  if (env.ASSETS) app.all("*", (c) => env.ASSETS!.fetch(c.req.raw));
  cached = { key, app };
  return app;
}

function wantsHtml(request: Request): boolean {
  const path = new URL(request.url).pathname;
  if (path === "/healthz" || path.startsWith("/api/") || path.startsWith("/ping/") || path.startsWith("/badge/") || path.startsWith("/auth/")) return false;
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const accept = request.headers.get("accept") ?? "";
  if (accept.includes("text/html")) return true;
  if (accept.includes("application/json") || accept.includes("text/plain")) return false;
  return path === "/";
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function misconfiguredHtml(msg: string): string {
  const safe = escapeHtml(msg);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <meta name="color-scheme" content="light dark"/>
  <title>cronlatch is not configured</title>
  <style>
    :root { color-scheme: light dark; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #f7f7f9; color: #17171c; }
    @media (prefers-color-scheme: dark) { :root { background: #0f1115; color: #e7e9ee; } }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
    main { max-width: 36rem; width: 100%; background: #fff; border: 1px solid #e4e4ea; border-radius: 10px; padding: 24px; }
    @media (prefers-color-scheme: dark) { main { background: #171a21; border-color: #2a2f3a; } }
    h1 { font-size: 1.35rem; margin: 0 0 12px; }
    p { margin: 0 0 10px; }
    .msg { color: #c81e1e; }
    @media (prefers-color-scheme: dark) { .msg { color: #f87171; } }
    a { color: #4f46e5; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.92em; }
  </style>
</head>
<body>
  <main role="alert">
    <h1>cronlatch is not configured</h1>
    <p class="msg">${safe}</p>
    <p>See the <a href="${SELF_HOSTING_DOCS}">self-hosting docs</a> for how to set <code>ADMIN_TOKEN</code> and <code>ENCRYPTION_KEY</code>.</p>
  </main>
</body>
</html>
`;
}

function misconfigured(request: Request, msg: string) {
  const text = `cronlatch is not configured: ${msg}\nSee ${SELF_HOSTING_DOCS}\n`;
  if (wantsHtml(request)) {
    return new Response(misconfiguredHtml(msg), {
      status: 500,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      },
    });
  }
  return new Response(text, { status: 500, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

export default {
  async fetch(request, env, ctx) {
    if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 24) return misconfigured(request, "set the ADMIN_TOKEN secret (at least 24 characters)");
    if (!env.ENCRYPTION_KEY || env.ENCRYPTION_KEY.length < 16) return misconfigured(request, "set the ENCRYPTION_KEY secret (at least 16 characters)");
    return (await appFor(env)).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
