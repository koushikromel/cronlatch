# Self-hosting

cronlatch runs as **one Worker and one SQLite-backed Durable Object** on your Cloudflare account. The dashboard is served as static assets by the same Worker.

## Requirements

- Node.js 22.23+, 24.22+ or 26.12+ on the machine you deploy from (Cloudflare's `cf` CLI requires it). The rest of the CLI runs on Node.js 18.18+.
- A Cloudflare account. The Free plan works (see [sizing](../README.md#sizing-on-the-workers-free-plan)); the Workers Paid plan raises every limit.
- Cloudflare's [`cf` CLI](https://developers.cloudflare.com/cf/) (release candidate). `cronlatch deploy` uses a locally installed `cf` if there is one, otherwise `npx cf@latest`. Sign in once with `npx cf auth login` (a browser opens; `cf` keeps its own login, separate from `wrangler login`). In CI, set `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID` or `--account-id`).

## Deploy

```sh
npx cronlatch deploy                 # Worker named "cronlatch" on <name>.<your-subdomain>.workers.dev
npx cronlatch deploy --name ops-cron # another name
npx cronlatch deploy --dry-run       # validate the bundle and config; deploys nothing
```

What happens:

1. Two secrets are generated locally: `ADMIN_TOKEN` (dashboard sign-in, full API access) and `ENCRYPTION_KEY` (encrypts channel secrets and secret headers).
2. The prebuilt bundle that ships inside the npm package (`worker.js`, the dashboard, the Durable Object binding and its SQLite storage declaration) is laid out as `cf` Build Output in a temporary directory, so nothing is built on your machine.
3. `cf deploy --prebuilt --secrets-file` uploads the Worker and both secrets in one step.
4. The URL and secrets are saved to `~/.config/cronlatch/instances/<name>.json` (mode 0600), and the CLI is pointed at the new instance (`~/.config/cronlatch/config.json`).
5. On a first install to `workers.dev`, cronlatch deploys once more to set `PUBLIC_URL` to the URL it just learned (so alerts link to the dashboard and jobs can't call the instance itself).

> **Back up `~/.config/cronlatch/instances/<name>.json`.** Without `ENCRYPTION_KEY`, stored channel tokens and secret headers can't be decrypted. Monitors and history are unaffected, but you would have to re-enter those secrets.

## Upgrade

```sh
npx cronlatch@latest upgrade [--name cronlatch]
```

Redeploys the newer bundle with the same Worker name. Secrets aren't touched, and Durable Object storage carries over. Variables and secret names you set with `--var` and `--secret` are remembered (secret values stay on the Worker) and declared again, because `cf` deploys exactly the bindings it is given. If `cf` refuses because the Worker was changed outside cronlatch (for example in the dashboard), review the change, then pass `--force`.

## Custom domain

```sh
npx cronlatch deploy --url https://cron.example.com
```

This adds a [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) (the zone must be on your Cloudflare account) and sets `PUBLIC_URL`. `upgrade` keeps using the saved URL.

## Configuration

Set variables with `--var KEY=value` and secrets with `--secret KEY=value` on `deploy` or `upgrade`, or in the Cloudflare dashboard. The generated config sets `keep_vars: true`, so variables you add in the dashboard survive upgrades.

| Name | Kind | Default | Purpose |
|---|---|---|---|
| `ADMIN_TOKEN` | secret | generated | Dashboard sign-in and full API access. At least 24 characters |
| `ENCRYPTION_KEY` | secret | generated | Encrypts stored secrets. At least 16 characters. **Don't change it** after you've stored secrets |
| `SESSION_SECRET` | secret | derived from `ADMIN_TOKEN` | Signs dashboard sessions. Changing `ADMIN_TOKEN` signs everyone out |
| `PUBLIC_URL` | var | set by `deploy` | Base URL for links in alerts; requests to this host are blocked for jobs |
| `LIMIT_MAX_MONITORS` | var | 1000 | Maximum monitors |
| `LIMIT_MAX_JOBS` | var | 1000 | Maximum scheduled jobs |
| `LIMIT_MIN_INTERVAL_SEC` | var | 60 | Shortest schedule allowed |
| `RETENTION_DAYS` | var | 30 | Days of history kept |
| `MAX_SUBREQUESTS_PER_TICK` | var | 40 | Outbound requests per alarm before the rest are deferred by a second. Keep under 50 on the Free plan |
| `ALLOW_PRIVATE_TARGETS` | var | unset | `true` lets jobs and webhooks call private and loopback addresses. For local development only |
| `BLOCKED_HOSTS` | var | unset | Comma-separated extra hostnames jobs may not call |
| `EMAIL_FROM` | var | unset | Sender address for email alerts |
| `RESEND_API_KEY` | secret | unset | Send email through [Resend](https://resend.com) |
| `EMAIL` | binding | unset | Send email through [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/). Add with `--email-binding`, and set `EMAIL_FROM` to an address on a domain you've onboarded |

Lowering a limit never deletes anything: monitors over the limit are **suspended** (shown in the dashboard) and resume automatically when there's room.

## Email alerts

Pick one:

```sh
# Cloudflare Email Sending (domain onboarded in your account)
npx cronlatch upgrade --email-binding --var EMAIL_FROM=alerts@example.com

# Resend
npx cronlatch upgrade --secret RESEND_API_KEY=re_… --var EMAIL_FROM=alerts@example.com
```

Settings in the dashboard shows whether email is configured.

## Backups and moving

- **Export** (Settings → Export, `cronlatch export -o backup.json`, or `GET /api/v1/export`) saves monitors, schedules, alert rules and channels as JSON. Add `--secrets` (admin only) to include channel tokens and secret headers in plain text.
- **Import** into any instance (`cronlatch import backup.json --keep-slugs`). `--keep-slugs` reuses ping URLs from the file when they're free, so existing scripts keep working after a move.
- Durable Object SQLite storage also supports Cloudflare's point-in-time recovery. The exact restore procedure for cronlatch hasn't been tested yet.

## Without the CLI

`packages/selfhost/cloudflare.config.ts` is a complete [cf](https://developers.cloudflare.com/cf/) config for deploying from a clone. It declares the two secrets, the Durable Object and the dashboard assets:

```sh
git clone https://github.com/koushikromel/cronlatch && cd cronlatch
npm install && npm run build
npx cf auth login                        # or set CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID)
cd packages/selfhost
printf 'ADMIN_TOKEN=%s\nENCRYPTION_KEY=%s\n' "$(openssl rand -hex 16)" "$(openssl rand -hex 16)" > .secrets.env
npm run deploy -- --secrets-file .secrets.env
rm .secrets.env                          # keep a copy somewhere safe: ENCRYPTION_KEY can't be recovered
```

`npm run deploy` is `cf deploy` run through a small wrapper that makes `wrangler` (which `cf` uses to bundle the Worker) visible in the workspace. `cf deploy` only uploads secrets that the config declares. Until both secrets exist, the Worker answers every request with a short "not configured" message. To change one later: `npx cf workers secrets update ADMIN_TOKEN --worker cronlatch`.

## Local development

```sh
cd packages/selfhost
printf 'ADMIN_TOKEN=%s\nENCRYPTION_KEY=%s\nALLOW_PRIVATE_TARGETS=true\n' "$(openssl rand -hex 16)" "$(openssl rand -hex 16)" > .dev.vars
npm run dev    # cf dev; http://localhost:8787
```

## Troubleshooting

- `npx cronlatch doctor` checks Node, reachability, the server version and your token, and lists monitors that are down.
- "cronlatch is not configured": `ADMIN_TOKEN` or `ENCRYPTION_KEY` is missing or too short.
- Jobs fail with "this host cannot be targeted": the URL resolves to a private address, is the instance itself, or is listed in `BLOCKED_HOSTS`.
