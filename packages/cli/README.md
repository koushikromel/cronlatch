# cronlatch

CLI and TypeScript SDK for [cronlatch](https://github.com/koushikromel/cronlatch): open-source cron jobs and heartbeat monitoring that run on your own Cloudflare account.

```sh
npx cronlatch deploy            # install cronlatch on your Cloudflare account (needs Node.js 22.12+)
npx cronlatch run --url https://…/ping/<key> -- ./backup.sh   # report a command's start, exit code and output
```

```ts
import { monitor, verifyRequest, Cronlatch } from "cronlatch";

await monitor(process.env.PING_URL!, async () => { /* your job */ });
const ok = await verifyRequest(request, process.env.CRONLATCH_SIGNING_SECRET!);
```

No runtime dependencies. Works in Node.js 18.18+, Workers, Deno, Bun and browsers.

Documentation: [CLI and SDKs](https://github.com/koushikromel/cronlatch/blob/main/docs/cli.md) · [self-hosting](https://github.com/koushikromel/cronlatch/blob/main/docs/self-hosting.md)

License: MIT. The bundled self-host Worker in `selfhost/` is AGPL-3.0-or-later (see `selfhost/LICENSE`).
