# Security policy

## Reporting a vulnerability

Please **don't open a public issue** for security problems. Use GitHub's private vulnerability reporting on this repository (Security → Report a vulnerability). Include what you found, how to reproduce it, and the version (`cronlatch --version`, or Settings in the dashboard).

You can expect an acknowledgement within a few days. This is a small open-source project, so there is no formal response-time guarantee, but security reports come first. We will credit you in the release notes unless you prefer not to be named.

## Supported versions

Until 1.0, only the latest release receives fixes.

## Scope

In scope: the Worker, API, dashboard, CLI/SDK and Python client in this repository, and the `cronlatch deploy` flow.
Out of scope: a self-hosted instance's own configuration (weak admin token, leaked secrets files), Cloudflare platform issues, and denial of service by an authenticated admin.

## Design notes for reviewers

- Admin token required to sign in (24+ characters); sessions are HttpOnly, SameSite=Lax cookies, and cookie-authenticated writes must come from the same origin.
- API tokens are stored as hashes. Channel secrets, secret headers and the signing secret are encrypted with AES-GCM (`ENCRYPTION_KEY`).
- Outbound requests (jobs, alert webhooks) are checked against private, loopback and reserved addresses and the instance itself, at every redirect hop.
- Ping URLs are bearer secrets and can be rotated.
- Strict CSP on the dashboard. See [docs/architecture.md](docs/architecture.md).
