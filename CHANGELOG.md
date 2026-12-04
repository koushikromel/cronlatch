# Changelog

## 0.1.0-rc4 (unreleased)

- Hosts: `Engine.nextWakeAt()` (also over RPC) reports when the engine next needs to run, so a host can spot a lost or stuck alarm and recover with `tick()`.

## 0.1.0-rc3 (unreleased)

- Hosts: `createApp({ publicUrls })` chooses the ping and badge URLs shown for each monitor.

## 0.1.0-rc2 (unreleased)

- Hosts: alert delivery and channel tests now honour the tenant's allowed channel kinds, so lowering limits disables a channel without deleting it.
- Hosts: `@cronlatch/core/testkit` exports `conformanceCases`, behaviour checks that any host subclassing `CronlatchDO` can run against its own class.
- The dashboard's source link now matches the release tag.
- Self-host bundle is 45% smaller (318 KB, 96 KB gzip): only zod's English messages are bundled.

## 0.1.0-rc1 (unreleased)

First release candidate.

- Heartbeat monitors: success, start, fail and exit-code pings; period and cron schedules with time zones; grace periods; hang detection; secret ping URLs with rotation; status badges.
- Scheduled jobs: cron or interval schedules; custom method, headers, secret headers and body; retries with backoff; status, body, regex, JSON and duration checks; Standard Webhooks signed requests; run now.
- Alerts: Telegram, Slack, Discord, email (Cloudflare Email Sending or Resend) and signed webhooks; recovery notices and reminders; maintenance windows; durable outbox with retries.
- Dashboard (Preact) with monitor management, history, incidents, alert log, settings, API tokens, import and export.
- JSON API with OpenAPI document; read, write and admin scopes.
- `cronlatch` CLI and TypeScript SDK (MIT): ping, run, monitors, export/import, `deploy` and `upgrade`.
- Python client (MIT).
- Self-hosting on one Worker and one SQLite-backed Durable Object.
- Safety: private-address and self-target blocking at every redirect hop, encrypted secrets, CSP, CSRF checks.
