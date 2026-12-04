# Alerts

## Channels

| Channel | Configuration | Notes |
|---|---|---|
| Telegram | `botToken`, `chatId` | Create a bot with [@BotFather](https://t.me/BotFather), add it to the chat, and use the numeric chat ID (or `@channelname`) |
| Slack | `webhookUrl` | An [incoming webhook](https://api.slack.com/messaging/webhooks) (`https://hooks.slack.com/services/…`) |
| Discord | `webhookUrl` | Channel settings → Integrations → Webhooks |
| Email | `to` (1-10 addresses) | Needs email configured on the instance ([self-hosting](self-hosting.md#email-alerts)) |
| Webhook | `url`, optional `secret` | JSON POST, signed when a secret is set |

Bot tokens, webhook URLs and webhook secrets are encrypted at rest and masked when read. **Send test** (`POST /api/v1/channels/{id}/test`) sends a test alert right away and reports the result.

A channel marked **default** is attached to every new monitor. `attachToAll` on creation also attaches it to every existing monitor. Each monitor's channel list can be edited on the monitor form or with `channelIds`.

## When alerts are sent

| Event | Alert | Condition |
|---|---|---|
| Monitor goes down | `down` | After `failureThreshold` consecutive failures (default 1) |
| Monitor recovers | `up` | If `notifyRecovery` is on (default) |
| Still down | `reminder` | Every `remindEveryMin` minutes, if set |

A down → up cycle is an **incident**, listed on the monitor page and at `GET /api/v1/incidents`.

## Maintenance windows

A maintenance window (for one monitor or all of them) suppresses alerts between its start and end. Monitors still change state, and each suppressed alert is logged as a `suppressed` event, so you can see what would have been sent.

## Delivery and retries

Alerts are written to an outbox in the same transaction as the state change, so a crash can't lose one. Delivery is retried after 30 seconds, 2 minutes, 10 minutes and 30 minutes (5 attempts in all), and every attempt is visible in **Alerts** in the dashboard and at `GET /api/v1/alerts`. Webhook and chat deliveries don't follow redirects.

## Webhook payload

```json
{
  "type": "monitor.down",
  "at": "2026-12-04T03:05:00Z",
  "monitor": { "id": "mon_…", "name": "Nightly backup", "kind": "heartbeat" },
  "reason": "No ping for 1 h 5 min (expected every 1 h, grace 5 min).",
  "incidentId": "inc_…",
  "url": "https://cronlatch.you.workers.dev/monitors/mon_…",
  "title": "DOWN: Nightly backup",
  "text": "Heartbeat \"Nightly backup\" is DOWN since 2026-12-04T03:05:00Z.\nReason: …"
}
```

`type` is one of `monitor.down`, `monitor.up`, `monitor.reminder` and `monitor.test`. `url` is null unless `PUBLIC_URL` is set (`cronlatch deploy` sets it).

When the channel has a `secret` (`whsec_…` plus base64, generated in the dashboard), requests carry Standard Webhooks headers, verifiable exactly like [job requests](jobs.md#verifying-signatures) but with the channel's own secret. Return any 2xx within 10 seconds to acknowledge.
