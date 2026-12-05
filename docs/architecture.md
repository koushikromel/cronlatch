# Architecture

```
 request ─▶ Worker (Hono app)
              ├─ /ping/*, /badge/*, /healthz       public, no auth
              ├─ /auth/*                           admin-token sign-in → session cookie
              ├─ /api/v1/*                         bearer token or session
              └─ everything else                   static dashboard (Workers static assets, SPA fallback)
                         │
                         ▼
            Durable Object "CronlatchDO" (SQLite) ── alarm ──▶ tick()
```

## Packages

| Package | Role |
|---|---|
| `packages/core` | The engine. `CronlatchEngine` is plain TypeScript over a SQL interface and injected clock, fetch, alarms and secret box, so it runs in unit tests without a network. `CronlatchDO` wraps it as a Durable Object. Also: schedules (croner), the state machine (`logic.ts`, pure functions), job execution with the SSRF guard, alert formatting and delivery, request signing, the migrations |
| `packages/server` | The HTTP API as a Hono app. It knows nothing about Cloudflare bindings: it takes a function that returns an engine client. Handles auth, sessions, CSRF, OpenAPI, badges |
| `packages/ui` | Preact single-page dashboard built with Vite |
| `packages/selfhost` | The deployable Worker: wires the server to a single Durable Object, serves the dashboard, bundled with esbuild |
| `packages/cli` | The npm package: CLI, SDK, `deploy`. Ships a copy of the self-host bundle |
| `clients/python` | Python client |

The server and engine expose extension points (limit overrides via `setLimits`, a `meta` hook for the dashboard, a `tenant` resolver) so that a different deployment can embed them. The self-host Worker uses the simplest version of each.

## One alarm

All timing runs from one Durable Object alarm. After every change the engine computes the earliest of:

- the next late-heartbeat deadline,
- the next job due or retry time,
- the next alert reminder or delivery retry,
- the next retention prune,

and sets the alarm to that. `tick()` then runs whatever is due: it marks heartbeats down, runs due jobs (up to 6 concurrently, within a subrequest budget; the remainder is deferred by one second), queues reminders, delivers outbox entries, and re-arms. An alarm with nothing due writes no rows.

## Storage

SQLite inside the Durable Object. Tables: `monitors` (config, state, secrets sealed), `channels`, `incidents`, `outbox` (alert deliveries, written in the same transaction as the state change), `maintenance`, `api_tokens` (hashed), `settings`, a migrations table, and one `ev_<day>` table per UTC day for history.

Writes are budgeted because Cloudflare bills by rows written: a ping updates the monitor row and appends one history row (2 rows; 1 when history is set to "changes only"), a job run is the same. Day-partitioned history means retention pruning is `DROP TABLE`, which costs no row writes. Migrations are append-only and tracked in the database.

## Request handling for jobs

Every outbound request, including redirect hops and alert webhooks, passes through `guard.ts`, which refuses non-http(s) URLs, credentials in URLs, ports other than 80, 443, 8080 and 8443, IP literals in private, loopback, link-local and reserved ranges (IPv4 and IPv6, including mapped addresses), `localhost`, single-label names and names ending in `.local`, `.internal`, `.lan` and similar, the instance's own host and anything in `BLOCKED_HOSTS`. Redirects are followed manually (max 3 for jobs, none for alerts), and response bodies are read only up to a limit. Cloudflare Workers can't reach private networks anyway; the guard is defence in depth and keeps results readable.

## Secrets

`ENCRYPTION_KEY` derives an AES-GCM key. Channel configs, secret headers and the signing secret are sealed with the record's identity as additional authenticated data, so a sealed value can't be moved to another record. API tokens are never stored in plain text (SHA-256 hashes), and dashboard sessions are HMAC-signed with a key derived from `ADMIN_TOKEN` (or `SESSION_SECRET`).

## Testing approach

- Engine tests run inside workerd with a fake clock and fake fetch, and assert the rows written per operation. They use `@cloudflare/vitest-plugin` with a test-only `test/cloudflare.config.ts` in core and selfhost. Dev, build, deploy, smoke and browser tests all go through `cf`; Wrangler is only installed because `cf` hands bundling and the local dev server to it.
- Server tests run the real app against the real Durable Object.
- The smoke test (`npm run smoke`) starts `cf dev` with the production bundle's entry point and uses real alarms.
- The browser test (`npm run e2e`) drives the dashboard in Chrome against `cf dev`.
