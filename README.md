# cronlatch

**Cron for serverless apps that tells you when it stops working.**
Open source. Runs on your own Cloudflare account with one command: no servers, no database to run.

cronlatch does two jobs with one monitor model, one alerting engine and one dashboard:

- **Scheduled jobs (we call you).** cronlatch sends an HTTP request on a cron schedule, in your time zone, with retries, signed requests and response checks. A job that fails or returns the wrong thing alerts you.
- **Heartbeats (you call us).** Your cron job, backup script, worker or CI pipeline pings a URL when it runs. If the ping is late, reports a failure, or a run hangs, you get alerted.

> **Status: v0.1.0 release candidate (rc4).** Everything below is implemented and tested locally against the real Workers runtime (workerd). It has **not yet been deployed to a real Cloudflare account**. See [What's verified](#whats-verified).

## Contents

- [Quick start](#quick-start)
- [Heartbeats](#heartbeats)
- [Scheduled jobs](#scheduled-jobs)
- [Alerts](#alerts)
- [CLI and SDKs](#cli-and-sdks)
- [API](#api)
- [How it works](#how-it-works)
- [Sizing on the Workers Free plan](#sizing-on-the-workers-free-plan)
- [Security](#security)
- [What's verified](#whats-verified)
- [Development](#development)
- [License](#license)

## Quick start

You need Node.js 22.23+, 24.22+ or 26.12+ (a requirement of Cloudflare's `cf` CLI; the rest of the CLI runs on Node.js 18.18+) and a Cloudflare account (the Free plan works). `cf` signs in with `npx cf auth login` (a browser opens once), or set `CLOUDFLARE_API_TOKEN` for non-interactive use.

```sh
npx cronlatch deploy
```

This uses Cloudflare's [cf CLI](https://developers.cloudflare.com/cf/) (`cf deploy --prebuilt`) to deploy one Worker and one Durable Object to **your** account. It:

1. generates an admin token and an encryption key on your machine,
2. deploys the prebuilt Worker and dashboard (nothing to clone or build),
3. sends the two secrets with the deploy (`cf deploy --secrets-file`),
4. prints your dashboard URL and admin token, and saves both in `~/.config/cronlatch/instances/cronlatch.json` (readable only by you).

Open the URL, sign in with the admin token, and create a monitor. Upgrading later keeps your data and secrets:

```sh
npx cronlatch@latest upgrade
```

Options: `--name` (Worker name), `--url https://cron.example.com` (custom domain), `--var KEY=value`, `--secret KEY=value`, `--email-binding`, `--force` (pass to `cf deploy`: upload even if the Worker was changed outside cronlatch), `--dry-run`. See [docs/self-hosting.md](docs/self-hosting.md).

## Heartbeats

Every heartbeat has a secret ping URL:

```sh
# at the end of your job
curl -fsS -m 10 --retry 3 https://cronlatch.you.workers.dev/ping/<key>
```

| Request | Meaning |
|---|---|
| `/ping/<key>` | Success |
| `/ping/<key>/start` | The run started (enables duration tracking and hang detection) |
| `/ping/<key>/fail` | The run failed: alert now |
| `/ping/<key>/<0-255>` | Exit code: `0` is success, anything else is a failure |

GET, POST and HEAD all work. With POST, the end of the body (the last 2 KB, such as your script's output) is stored with the event.

A heartbeat is **late** after its period (or cron time) passes, and **down** after the grace period too. A heartbeat that has never pinged stays **waiting**, so a new monitor never alarms by itself. Wrap any command to report start, exit code and output in one go:

```sh
npx cronlatch run --url https://…/ping/<key> -- ./backup.sh
```

More: [docs/heartbeats.md](docs/heartbeats.md).

## Scheduled jobs

A job calls your URL on a 5-field cron schedule in any IANA time zone (daylight-saving changes handled), or every N minutes, hours or days.

- **Request:** method, headers, body, and **secret headers** (encrypted at rest, never shown again), timeout up to 30 s.
- **Retries** with exponential backoff (0-5 retries).
- **Checks:** status codes, body contains / does not contain / matches regex, JSON field equals, maximum duration. With no checks, any 2xx passes.
- **Signed requests** using [Standard Webhooks](https://www.standardwebhooks.com/) (`webhook-id`, `webhook-timestamp`, `webhook-signature`), plus `x-cronlatch-run-id` for idempotency. Verify in one line:

```ts
import { verifyRequest } from "cronlatch";
if (!(await verifyRequest(request, process.env.CRONLATCH_SIGNING_SECRET!))) return new Response("bad signature", { status: 401 });
```

- **Run now**, pause and resume. If runs were missed (for example during an outage), cronlatch runs once and carries on with the schedule rather than replaying every missed run.

More: [docs/jobs.md](docs/jobs.md) and [examples/](examples/).

## Alerts

Telegram, Slack, Discord, email (Cloudflare Email Sending or Resend) and signed webhooks.

- Alert on the first failure or after N in a row; recovery notices; optional reminders while down.
- Maintenance windows suppress alerts for one monitor or all of them.
- Every delivery is queued and retried (30 s, 2 min, 10 min, 30 min) and shown in the alert log.

More: [docs/alerts.md](docs/alerts.md).

## CLI and SDKs

`npm i cronlatch` gives you the CLI and a TypeScript SDK with no runtime dependencies that works in Node 18+, Workers, Deno, Bun and browsers. `cronlatch` for Python uses only the standard library.

```ts
import { monitor, Cronlatch } from "cronlatch";

await monitor(process.env.PING_URL!, async () => { await nightlyExport(); });

const cl = new Cronlatch({ url: process.env.CRONLATCH_URL!, token: process.env.CRONLATCH_TOKEN! });
await cl.ensureMonitor({ kind: "job", name: "Invoice sync", schedule: { kind: "cron", cron: "*/15 * * * *", tz: "Europe/Berlin" }, job: { url: "https://api.example.com/sync", method: "POST" } });
```

```python
from cronlatch import monitor

with monitor(PING_URL):
    run_backup()
```

More: [docs/cli.md](docs/cli.md), [packages/cli](packages/cli), [clients/python](clients/python).

## API

Everything in the dashboard is available over a JSON API at `/api/v1`, authenticated with API tokens (read-only or read/write) created in Settings. Errors use RFC 9457 problem details. The OpenAPI document is served at `/api/v1/openapi.json`. See [docs/api.md](docs/api.md).

Status badges, separate from the secret ping URL: `/badge/<badge-id>.svg`, plus a shields.io-compatible `/badge/<badge-id>.json`.

## How it works

```
             ┌──────────────── your Cloudflare account ────────────────┐
 pings  ───▶ │ Worker ──▶ Durable Object (SQLite) ──alarm──▶ jobs, alerts │ ───▶ your URLs, Slack, …
 browser ──▶ │   └─ static dashboard (Workers static assets)             │
             └──────────────────────────────────────────────────────────┘
```

One Worker routes requests; one SQLite-backed Durable Object holds all state and wakes itself with a single alarm at the next deadline (next job, next late heartbeat, next alert retry). There are no cron triggers, queues or external databases. History is stored in day-partitioned tables, so pruning old days drops a whole table instead of deleting rows. Details: [docs/architecture.md](docs/architecture.md).

## Sizing on the Workers Free plan

The Free plan's tightest limit is 100,000 SQLite rows written per day. cronlatch's tests count rows written the way Cloudflare bills them:

| Event | Rows written (measured in workerd) |
|---|---|
| Heartbeat ping | 2 (state + history) |
| Heartbeat ping, history set to "changes only" | 1 |
| Scheduled job run | 2 |
| Alarm with nothing due | 0 |

Example: 50 heartbeats every 5 minutes plus 10 jobs every minute is 28,800 events a day, so about 57,600 rows (58% of the Free allowance), or less with "changes only" history. Other Free-plan limits apply too (100,000 Worker requests a day, 50 subrequests per invocation, which caps how many jobs one alarm can run before deferring the rest by a second). These numbers come from local tests, not yet from a real account.

## Security

- The admin token signs you in to the dashboard (an HttpOnly, SameSite session cookie), and API tokens are stored hashed.
- Channel secrets and secret headers are encrypted with AES-GCM using your `ENCRYPTION_KEY`.
- Jobs and webhooks can't target private, loopback or link-local addresses, or the instance itself. Redirects are re-checked at every hop.
- Strict Content-Security-Policy on the dashboard, CSRF protection for cookie sessions, and rate limits on pings and sign-in.

Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## What's verified

| Area | How |
|---|---|
| Engine, storage costs, alarms, retries, alerts | 119 unit and integration tests (including the host conformance kit) in workerd (`@cloudflare/vitest-plugin`) |
| HTTP API, auth, CSRF, limits | 22 tests against the real Worker |
| Dashboard | 16 unit and component tests, and a 16-step browser test in Chrome against `cf dev` |
| End to end | an 18-check smoke test against `cf dev`: real alarms fire jobs and alerts, signed webhooks verify, and the CLI and Python client report runs |
| Deploy | `cronlatch deploy --dry-run` validated by the real cf |
| **Not yet verified** | a deploy to a real account; Free-plan CPU limits for Durable Objects; alarm timing in production; email delivery; the "Deploy to Cloudflare" button (not built yet) |

## Development

```sh
npm install
npm run build      # dashboard, self-host bundle, CLI
npm test           # all packages + Python
npm run smoke      # cf dev end-to-end
node scripts/e2e-ui.mjs   # browser test (needs Chrome)
npm run check      # everything above + typecheck + purity scan
```

The dashboard dev server proxies to `cf dev`: run `npm run dev` in `packages/selfhost` (with a `.dev.vars` holding `ADMIN_TOKEN` and `ENCRYPTION_KEY`) and `npm run dev -w @cronlatch/ui`.

| Package | What | License |
|---|---|---|
| `packages/core` | Engine: schedules, state machine, jobs, alerts, storage | AGPL-3.0 |
| `packages/server` | HTTP API, auth, badges, OpenAPI | AGPL-3.0 |
| `packages/ui` | Dashboard (Preact + Vite) | AGPL-3.0 |
| `packages/selfhost` | The deployable Worker | AGPL-3.0 |
| `packages/cli` | `cronlatch` on npm: CLI + SDK | MIT |
| `clients/python` | `cronlatch` for Python | MIT |

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md); contributors sign the [CLA](CLA.md).

## License

The server, dashboard and engine are licensed under the [GNU AGPL v3.0](LICENSE) (or later). If you run a modified version as a network service, you must offer its source to its users; the dashboard links to the source of the running version. The CLI, SDK and Python client are [MIT](packages/cli/LICENSE), so you can embed them in any project.
