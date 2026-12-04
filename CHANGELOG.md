# Changelog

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
