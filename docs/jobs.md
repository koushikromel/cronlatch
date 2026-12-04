# Scheduled jobs

A job monitor makes an HTTP request on a schedule and alerts you when it fails. It replaces a crontab line on a server you'd otherwise have to keep running, or platform cron triggers that fail silently.

## Defining a job

```json
{
  "kind": "job",
  "name": "Nightly invoice sync",
  "schedule": { "kind": "cron", "cron": "0 2 * * *", "tz": "America/New_York" },
  "job": {
    "url": "https://api.example.com/tasks/sync-invoices",
    "method": "POST",
    "headers": { "content-type": "application/json" },
    "secretHeaders": { "authorization": "Bearer …" },
    "body": "{\"full\": false}",
    "timeoutMs": 30000,
    "retries": 3,
    "retryBackoffSec": 60,
    "assertions": [
      { "type": "status", "in": [200, 202] },
      { "type": "json_path", "path": "$.ok", "equals": true }
    ],
    "sign": true
  },
  "alert": { "failureThreshold": 1, "notifyRecovery": true }
}
```

| Field | Default | Notes |
|---|---|---|
| `url` | required | http or https. Private and loopback addresses and the instance itself are refused |
| `method` | `GET` | GET, POST, PUT, PATCH, DELETE, HEAD. GET and HEAD send no body |
| `headers` | `{}` | Up to 30. `host`, `content-length` and the signature headers can't be set |
| `secretHeaders` | `{}` | Encrypted at rest and masked when read. Send the masked value back to keep a secret unchanged |
| `body` | none | Up to 64 KB |
| `timeoutMs` | 10000 | 1,000 to 30,000 |
| `retries` | 2 | 0-5. Retry *n* waits `retryBackoffSec × 2^(n-1)` |
| `retryBackoffSec` | 30 | 5-3600 |
| `assertions` | `[]` | See below. With none, any 2xx passes |
| `sign` | `true` | Add Standard Webhooks signature headers |

## Schedules and time zones

Cron uses five fields (`minute hour day-of-month month day-of-week`) with ranges, steps, lists, names (`MON-FRI`, `JAN`) and nicknames (`@daily`, `@hourly`), evaluated in any IANA time zone. Across daylight-saving changes, a time that doesn't exist that day (02:30 when clocks jump from 02:00 to 03:00) runs at 03:00, and a time that occurs twice (01:30 when clocks fall back) runs once. The dashboard and `GET /api/v1/tools/cron-preview?cron=…&tz=…` show the next runs and a plain-English description before you save.

The shortest interval is 1 minute (`LIMIT_MIN_INTERVAL_SEC`). If runs are missed (for example, the instance was unavailable), cronlatch runs the job once when it can and then continues with the next scheduled time. It never replays a backlog.

## What counts as a failure

A run fails if the request can't be made (DNS, TLS, refused, timeout, more than 3 redirects, blocked target) or any assertion fails:

| Assertion | Example |
|---|---|
| `status` | `{ "type": "status", "in": [200, 204] }`. Replaces the default 2xx check |
| `body_contains` | `{ "type": "body_contains", "value": "\"status\":\"ok\"" }` |
| `body_not_contains` | `{ "type": "body_not_contains", "value": "error" }` |
| `body_regex` | `{ "type": "body_regex", "pattern": "processed: [1-9]" }` |
| `json_path` | `{ "type": "json_path", "path": "$.data.items[0].ok", "equals": true }` |
| `max_duration` | `{ "type": "max_duration", "ms": 5000 }` |

A failed run is retried up to `retries` times. Only when the last retry fails does it count towards `failureThreshold`. The first 2 KB of each response is kept in the run history.

## Request headers

Every request carries:

| Header | Value |
|---|---|
| `user-agent` | `cronlatch/0.1 (+https://github.com/koushikromel/cronlatch)` |
| `x-cronlatch-monitor` | the monitor ID |
| `x-cronlatch-run-id` | `<monitorId>.<scheduled unix seconds>`, the same on every retry of a run |
| `x-cronlatch-attempt` | 1 for the first try, 2 for the first retry, … |
| `x-cronlatch-scheduled-at` | ISO time the run was scheduled for |
| `webhook-id`, `webhook-timestamp`, `webhook-signature` | Standard Webhooks signature (when `sign` is on). `webhook-id` equals the run ID |

Use `x-cronlatch-run-id` (or `webhook-id`) as an **idempotency key**. A retry after a timeout may reach your handler even if the first attempt eventually succeeded.

## Verifying signatures

The signing secret (`whsec_…`) is shown under **Settings → Request signing**. One secret covers every job on the instance. Rotating it takes effect immediately, so deploy the new secret to your endpoints first.

TypeScript (Node 18+, Workers, Deno, Bun, Next.js):

```ts
import { verifyRequest } from "cronlatch";

export async function POST(request: Request) {
  if (!(await verifyRequest(request, process.env.CRONLATCH_SIGNING_SECRET!))) {
    return new Response("invalid signature", { status: 401 });
  }
  const runId = request.headers.get("x-cronlatch-run-id");
  // … do the work, once per runId
  return Response.json({ ok: true });
}
```

Python:

```python
from cronlatch import verify_signature

if not verify_signature(SECRET, request.headers, request.get_data()):
    abort(401)
```

Any [Standard Webhooks library](https://github.com/standard-webhooks/standard-webhooks/tree/main/libraries) also works. Signatures older or newer than 5 minutes are rejected by default. See [examples/](../examples) for complete handlers.

## Run now

The **Run now** button (`POST /api/v1/monitors/{id}/run` or `cronlatch monitors run <id>`) makes one immediate request without retries and returns the result. It doesn't move the schedule. Its run ID is `<monitorId>.manual.<ms>`.

## Limits that apply on Cloudflare

- An invocation can make at most 50 outbound requests on the Free plan (more on Paid). cronlatch reserves 4 per job (the request plus up to 3 redirects) and 40 per alarm by default (`MAX_SUBREQUESTS_PER_TICK`). Jobs beyond that run one second later.
- Jobs due at the same moment run up to 6 at a time.
- Timeouts are capped at 30 seconds. For longer work, have the endpoint start the work and report completion with a heartbeat.
