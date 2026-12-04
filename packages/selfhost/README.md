# @cronlatch/selfhost

The deployable cronlatch Worker: the HTTP API and dashboard in front of one SQLite-backed Durable Object.

- Deploy with `npx cronlatch deploy` (recommended), or from a clone with `wrangler deploy` (see [docs/self-hosting.md](../../docs/self-hosting.md)).
- `npm run build` writes `dist/worker.js`, `dist/ui/` and `dist/manifest.json`, which the CLI embeds.
- `wrangler.jsonc` here is a development config.

License: AGPL-3.0-or-later.
