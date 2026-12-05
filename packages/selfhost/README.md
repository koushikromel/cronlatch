# @cronlatch/selfhost

The deployable cronlatch Worker: the HTTP API and dashboard in front of one SQLite-backed Durable Object.

- Deploy with `npx cronlatch deploy` (recommended), or from a clone with `npm run deploy` (`cf deploy`) (see [docs/self-hosting.md](../../docs/self-hosting.md)).
- `npm run build` writes `dist/worker.js`, `dist/ui/` and `dist/manifest.json`, which the CLI embeds.
- `cloudflare.config.ts` is the Worker's configuration (name, bindings, Durable Object, assets); `npm run build` runs `cf build` on it and the CLI deploys from that description. `wrangler.config.ts` holds the build settings `cf` hands to Wrangler's bundler.
- `npm run dev` is `cf dev` and `npm run deploy` is `cf deploy`. Both go through `scripts/cf.mjs`, which makes the hoisted `wrangler` visible to `cf` (it only looks in this package's own `node_modules`).

License: AGPL-3.0-or-later.
