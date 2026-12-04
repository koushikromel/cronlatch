# Contributing

Thanks for helping. Bug reports, docs fixes, and focused features are all welcome.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- **Contributor License Agreement.** Contributions to the AGPL-licensed parts are accepted under the [CLA](CLA.md), which lets the project owner keep licensing the code consistently. By opening a pull request you confirm you have read it and agree to it, and a bot or maintainer will ask you to say so explicitly in the PR. Contributions to the MIT parts (`packages/cli`, `clients/python`) are made under the MIT license.
- Be kind: see the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

```sh
git clone https://github.com/koushikromel/cronlatch && cd cronlatch
npm install
npm run build
npm test            # unit and integration tests, plus the Python client
npm run smoke       # end to end against wrangler dev
npm run e2e         # browser test; needs Google Chrome (CHROME_PATH to override)
npm run check       # all of the above plus typecheck and the repository scans
```

Node.js 22.12+ and Python 3.8+ are enough. Everything runs locally; no Cloudflare account is needed.

## Guidelines

- TypeScript, strict. Keep the engine (`packages/core`) free of Cloudflare-specific imports outside `do.ts`.
- Every behaviour change needs a test. Storage changes need a test that asserts rows written (see `packages/core/test/engine.test.ts`), because rows written is the Free-plan limit.
- Don't add runtime dependencies to `packages/cli`; it must stay dependency-free.
- Migrations are append-only: add a new one, never edit an old one.
- Limits and quotas are configuration (`LIMIT_*` variables and the engine's `setLimits`), not hard-coded policies.
- Keep user-visible strings plain and specific; say what happened and what to do.
- Run `npm run check` before opening a PR. CI runs the same.

## Licenses

| Path | License |
|---|---|
| `packages/core`, `packages/server`, `packages/ui`, `packages/selfhost`, `scripts`, `docs` | AGPL-3.0-or-later |
| `packages/cli`, `clients/python`, `examples` | MIT |

New files carry an `SPDX-License-Identifier` header.
