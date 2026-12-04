# HTTP API

Base URL: `https://<your-instance>/api/v1`. The OpenAPI 3.1 document is at `/api/v1/openapi.json` and linked from the dashboard sidebar.

## Authentication

```sh
curl -H "authorization: Bearer clt_…" https://cronlatch.you.workers.dev/api/v1/monitors
```

| Credential | Scopes | Created |
|---|---|---|
| Admin token (`ADMIN_TOKEN`) | read, write, admin | At deploy |
| API token (`clt_…`) | read, or read + write | Settings → API tokens. Shown once and stored hashed |
| Dashboard session | read, write, admin | Signing in with the admin token. Cookie writes must come from the same origin |

`admin` covers tokens, settings, the signing secret and exports that include secrets.

## Errors

Errors use [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details:

```json
{ "type": "about:blank", "title": "Invalid request", "status": 400, "detail": "schedule.cron: …", "code": "invalid" }
```

| Status | `code` |
|---|---|
| 400 | `invalid` (validation; see `detail`) |
| 401 | `unauthorized` |
| 403 | `forbidden` (missing scope, cross-origin) or `limit` (instance limit reached) |
| 404 | `not_found` |
| 409 | `conflict` |
| 429 | `rate_limited` |
| 503 | `unavailable` |

## Endpoints

| Method | Path | What | Scope |
|---|---|---|---|
| `GET` | `/meta` | Server version, mode, and (when authenticated) settings, usage and limits | public |
| `GET` | `/summary` | Monitor counts by status | read |
| `GET` | `/monitors` | List monitors | read |
| `POST` | `/monitors` | Create a monitor (heartbeat or job) | write |
| `GET` | `/monitors/{id}` | Get a monitor | read |
| `PATCH` | `/monitors/{id}` | Update a monitor | write |
| `DELETE` | `/monitors/{id}` | Delete a monitor | write |
| `POST` | `/monitors/{id}/pause` | Pause a monitor | write |
| `POST` | `/monitors/{id}/resume` | Resume a monitor | write |
| `POST` | `/monitors/{id}/run` | Run a job now | write |
| `POST` | `/monitors/{id}/rotate-key` | Issue a new ping URL (the old one stops working) | write |
| `GET` | `/monitors/{id}/events` | Ping and run history, newest first | read |
| `GET` | `/monitors/{id}/incidents` | Incidents for a monitor | read |
| `GET` | `/monitors/{id}/alerts` | Alert deliveries for a monitor | read |
| `GET` | `/events/recent` | Recent activity across monitors | read |
| `GET` | `/incidents` | Incidents, newest first | read |
| `GET` | `/channels` | List alert channels (secrets masked) | read |
| `POST` | `/channels` | Create an alert channel | write |
| `PATCH` | `/channels/{id}` | Update a channel | write |
| `DELETE` | `/channels/{id}` | Delete a channel | write |
| `POST` | `/channels/{id}/test` | Send a test alert | write |
| `GET` | `/alerts` | Alert delivery log | read |
| `GET` | `/maintenance` | Maintenance windows | read |
| `POST` | `/maintenance` | Create a maintenance window (alerts are suppressed) | write |
| `DELETE` | `/maintenance/{id}` | Delete a maintenance window | write |
| `GET` | `/tokens` | List API tokens | admin |
| `POST` | `/tokens` | Create an API token (shown once) | admin |
| `DELETE` | `/tokens/{id}` | Revoke an API token | admin |
| `GET` | `/settings` | Instance settings | read |
| `PATCH` | `/settings` | Update settings | admin |
| `POST` | `/settings/signing-secret/reveal` | Reveal the request-signing secret | admin |
| `POST` | `/settings/signing-secret/rotate` | Rotate the request-signing secret | admin |
| `GET` | `/usage` | Usage this month and limits | read |
| `GET` | `/export` | Export monitors and channels as JSON | read |
| `POST` | `/import` | Import an export file | write |
| `GET` | `/tools/cron-preview` | Validate a cron expression and list the next runs | read |

Outside `/api/v1`:

| Method | Path | What |
|---|---|---|
| GET, POST, HEAD | `/ping/<key>[/start\|/fail\|/<code>]` | Heartbeat pings ([heartbeats](heartbeats.md)) |
| GET | `/badge/<badgeId>.svg`, `.json` | Status badges |
| GET | `/healthz` | `{ ok, version }` |
| POST | `/auth/login`, `/auth/logout` | Dashboard sessions |

## Examples

```sh
API=https://cronlatch.you.workers.dev/api/v1
AUTH="authorization: Bearer $CRONLATCH_TOKEN"

# Create a heartbeat that expects a ping every day at 03:00 Berlin time
curl -sS -X POST "$API/monitors" -H "$AUTH" -H 'content-type: application/json' -d '{
  "kind": "heartbeat", "name": "Nightly backup", "tags": ["prod"],
  "schedule": { "kind": "cron", "cron": "0 3 * * *", "tz": "Europe/Berlin" },
  "graceSec": 1800
}'   # → { "id": "mon_…", "pingUrl": "https://…/ping/…", … }

# Pause, resume, run now
curl -sS -X POST "$API/monitors/mon_…/pause" -H "$AUTH"
curl -sS -X POST "$API/monitors/mon_…/run" -H "$AUTH"

# History, newest first (page with ?before=<nextBefore>)
curl -sS "$API/monitors/mon_…/events?limit=50" -H "$AUTH"
```

The monitor schema is documented in [jobs](jobs.md#defining-a-job) and [heartbeats](heartbeats.md), and in full in the OpenAPI document. `PATCH` accepts any subset of the create fields except `kind`.

## Export format

`GET /export` returns:

```json
{ "format": "cronlatch-export", "version": 1, "exportedAt": "…", "includesSecrets": false, "monitors": [ … ], "channels": [ … ] }
```

`POST /import` accepts the same document, with `?keepSlugs=true` to reuse ping keys when they're free. Monitors refer to channels by position in the file, so channels are recreated and re-linked.
