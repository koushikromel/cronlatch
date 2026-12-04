# Heartbeats

A heartbeat monitor waits for pings. If one doesn't arrive in time, you get an alert.

## Ping URLs

Each heartbeat has a ping URL like `https://cronlatch.you.workers.dev/ping/<key>`. The key is a secret: anyone who has it can ping. If it leaks, rotate it (monitor page → Rotate, or `POST /api/v1/monitors/{id}/rotate-key`); the old URL stops working immediately.

| Path | Signal |
|---|---|
| `/ping/<key>` | success |
| `/ping/<key>/start` | a run started |
| `/ping/<key>/fail` | failure |
| `/ping/<key>/<code>` | exit code 0-255: `0` means success, anything else is a failure |

- **Methods:** GET, HEAD and POST. CORS is open, so browsers can ping too.
- **Body:** for POST, cronlatch stores the **last 2,048 characters** of the body with the event, which is where a script's error usually is. The CLI and SDKs send at most the last 10 KB.
- **Responses:** `200 OK`; `404` for an unknown key; `429` above 60 pings a minute for one monitor.
- **Paused** monitors aren't checked for missed pings. A ping to a paused monitor un-pauses it, so a job that starts running again is monitored again.

## Schedules

- **Every N:** `{ "kind": "period", "periodSec": 3600 }`. The next ping is due one period after the last one.
- **Cron:** `{ "kind": "cron", "cron": "0 3 * * *", "tz": "Europe/London" }`. A ping is due at each cron time. Use this when "daily at 03:00" matters more than "every 24 hours".

The **grace period** (`graceSec`, default 5 minutes) is how long cronlatch waits after the due time before declaring the monitor down. Allow for how long the job normally takes plus clock drift.

## States

| State | Meaning |
|---|---|
| waiting (`new`) | Created but never pinged. Never alerts, so you can create monitors before wiring them up |
| up | The last ping was a success and the next one isn't due yet |
| late | Past the due time, still within grace (shown in the dashboard; no alert) |
| running | A `/start` was received and the run hasn't finished |
| down | Grace expired, a failure was reported, or a run exceeded its maximum runtime |
| paused | Not checked |
| suspended | Over an instance limit (see [self-hosting](self-hosting.md#configuration)) |

## Start and runtime

Sending `/start` before the work and success or failure after it gives you:

- **durations** on the monitor page (the time between start and finish), and
- **hang detection.** If no finish arrives within `heartbeat.maxRuntimeSec` (default: the grace period), the run counts as failed.

## Wrapping commands

```sh
# Node.js
npx cronlatch run --url "$PING_URL" -- pg_dump mydb -f /backups/db.sql
# Python
python -m cronlatch run --url "$PING_URL" -- ./backup.sh
```

Both send `/start`, run the command with your terminal attached, and then send the exit code with the end of the output and a summary line (`$ command`, `exit 1 after 12.3s`). They exit with the command's own code, so they drop into crontab, systemd or CI without changing behaviour. If the cronlatch instance is unreachable, the command still runs and its exit code is unchanged: monitoring never breaks your job. `--no-start` skips the start ping; `CRONLATCH_PING_URL` can replace `--url`.

## Alerting

Each monitor has alert rules:

- `failureThreshold`: consecutive failures before going down (default 1).
- `notifyRecovery`: send a message when it comes back up (default on).
- `remindEveryMin`: repeat the alert while it stays down (0 = off).

Alerts go to the monitor's channels. New monitors get every channel marked as default. See [alerts](alerts.md).

## Badges

Every monitor has a status badge at `/badge/<badgeId>.svg`, and a JSON version at `/badge/<badgeId>.json` for shields.io's endpoint badges. The badge ID is separate from the ping key, so publishing a badge doesn't let anyone ping.
