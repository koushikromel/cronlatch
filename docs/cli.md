# CLI and SDKs

## Install

```sh
npm i cronlatch          # library (TypeScript types included, no dependencies)
npx cronlatch <command>  # CLI without installing
pip install cronlatch    # Python client (standard library only; Python 3.9+)
```

The npm package and the Python package are MIT licensed.

## CLI

```
cronlatch deploy [--name cronlatch] [--dry-run] [--url https://cron.example.com]
                 [--var K=V] [--secret K=V] [--email-binding] [--account-id id]
cronlatch upgrade [--name cronlatch] [--dry-run]
cronlatch login --url <url> --token <token>
cronlatch doctor
cronlatch ping <ping-url> [start|fail|<exit-code>] [--body <text>]
cronlatch run --url <ping-url> [--no-start] [--] <command> [args…]
cronlatch monitors [list] [--json]
cronlatch monitors show <id> [--json]
cronlatch monitors create --name <name> (--every <30m|6h|1d> | --cron "<expr>" [--tz <zone>])
                          [--job-url <url> [--method POST] [--body <text>]] [--grace <5m>] [--tag <t>]…
cronlatch monitors pause|resume|run|delete <id>
cronlatch export [--secrets] [-o file.json]
cronlatch import <file.json> [--keep-slugs]
```

- **Credentials:** `cronlatch login`, or `CRONLATCH_URL` and `CRONLATCH_TOKEN`, or `--url` and `--token`. `login` saves to `~/.config/cronlatch/config.json` (mode 0600; `CRONLATCH_CONFIG_DIR` or `XDG_CONFIG_HOME` change the location). `deploy` logs you in to the instance it creates.
- **Exit codes:** 0 success, 1 failure, 64 usage error. `run` exits with the wrapped command's code.
- **`doctor`** checks Node.js, that the instance is reachable, its version, that your token works, and lists monitors that are down or late.
- **Environment for `deploy`:** `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for non-interactive use; `CRONLATCH_CF` to point at a specific `cf` executable (otherwise the project's `cf` is used, or `npx cf@latest`). Without an API token, `cf` uses the login from `npx cf auth login`.

## TypeScript SDK

Works in Node.js 18+, Cloudflare Workers, Deno, Bun and browsers (it only uses `fetch` and Web Crypto).

```ts
import { ping, monitor, signalUrl, verifyRequest, verifySignature, sign, Cronlatch, CronlatchError } from "cronlatch";
```

### Pinging

```ts
await ping(url);                    // success. Never throws; returns false if it couldn't be delivered
await ping(url, "start");
await ping(url, "fail", { body: "disk full" });
await ping(url, 2);                 // exit code
const result = await monitor(url, async () => doWork());  // start, then success or fail (with the error), returns/rethrows
```

`ping` retries twice on network errors, 5xx and 429 responses, times out after 10 seconds, and sends at most the last 10 KB of the body. Pinging never makes your job fail.

### Verifying requests

```ts
const ok = await verifyRequest(request, secret);            // a Fetch API Request
const ok2 = await verifySignature({ secret, id, timestamp, signature, body });
```

### Managing monitors

```ts
const cl = new Cronlatch({ url: "https://cronlatch.you.workers.dev", token: process.env.CRONLATCH_TOKEN! });

const { monitor: m, created } = await cl.ensureMonitor({   // creates it, or updates the one with that name and kind: safe to run on every deploy
  kind: "heartbeat", name: "Nightly backup",
  schedule: { kind: "cron", cron: "0 3 * * *", tz: "UTC" }, graceSec: 1800,
});
console.log(m.pingUrl);

await cl.monitors.list({ tag: "prod" });   // also get, create, update, delete, pause, resume, run, rotateKey, events
await cl.monitors.pause(m.id);
await cl.channels.list();                    // also create, update, delete, test
await cl.exportData();
```

Errors are thrown as `CronlatchError` with the HTTP `status` and the API's `problem` details.

## Python

```python
from cronlatch import ping, monitor, Client, verify_signature

ping(PING_URL)                       # never raises; returns bool
ping(PING_URL, "fail", body="oops")

with monitor(PING_URL):              # start, then success; on an exception sends fail with the traceback and re-raises
    run_backup()

@monitor(PING_URL)
def nightly(): ...

client = Client("https://cronlatch.you.workers.dev", token)
client.ensure_monitor(kind="heartbeat", name="Nightly backup", schedule={"kind": "period", "periodSec": 86400})
verify_signature(secret, request.headers, request.body)
```

`python -m cronlatch ping <url> [signal]` and `python -m cronlatch run --url <url> -- <command>` behave like the Node CLI.
