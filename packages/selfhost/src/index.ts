// SPDX-License-Identifier: AGPL-3.0-or-later
import { CronlatchDO, engineClient, VERSION, type CoreEnv } from "@cronlatch/core";
import { createApp, deriveSessionSecret } from "@cronlatch/server";

export { CronlatchDO };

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

function misconfigured(msg: string) {
  return new Response(`cronlatch is not configured: ${msg}\nSee https://github.com/koushikromel/cronlatch/blob/main/docs/self-hosting.md\n`, { status: 500, headers: { "content-type": "text/plain" } });
}

export default {
  async fetch(request, env, ctx) {
    if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 24) return misconfigured("set the ADMIN_TOKEN secret (at least 24 characters)");
    if (!env.ENCRYPTION_KEY || env.ENCRYPTION_KEY.length < 16) return misconfigured("set the ENCRYPTION_KEY secret (at least 16 characters)");
    return (await appFor(env)).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
