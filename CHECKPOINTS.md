# Checkpoints

Each milestone commit is made only after its full test suite passes.

| Milestone | Tests at commit |
|---|---|
| M1 core engine | @cronlatch/core: 108 passed (5 files), `tsc` clean, purity check passed |
| M2 server + API | core 108, server 3, selfhost 17 (128 total); `wrangler dev` smoke 13/13 (alarm-driven alerts + scheduled job on real workerd); `tsc` clean; purity passed |
| M3 dashboard | core 109, server 4, ui 16, selfhost 17 (146 total); smoke `--with-ui` 15/15; browser e2e (Chrome, real workerd) 16/16; UI bundle 28 KB JS + 4 KB CSS gzip; `tsc` clean; purity passed |
| M4 clients + deploy | core 109, server 4, ui 16, selfhost 17, cli/sdk 21 (incl. real `wrangler deploy --dry-run`), python 11 (178 total); smoke 18/18 (incl. CLI `run`, Python `run`, SDK signature check against the live server); browser e2e 16/16; `tsc` clean; purity passed |
| M5 docs + release candidate | core 112, server 4, ui 16, selfhost 17, cli/sdk 21, python 11 (181 total); smoke 18/18; browser e2e 16/16; `tsc` clean; purity (tree + full history) and secret scan (tree + full history) passed |
| rc2 host extension points | core 119 (incl. 6-case host conformance kit, channel-kind delivery test), server 4, ui 16, selfhost 17, cli/sdk 21, python 11 (188 total); smoke 18/18; browser e2e 16/16; `tsc` clean; purity + secret scans (tree + history) passed; self-host bundle 318 KB / 96 KB gzip |
| rc3 publicUrls hook | core 119, server 5 (adds host ping/badge URL test), ui 16, selfhost 17, cli/sdk 21, python 11 (189 total); smoke 18/18; browser e2e 16/16; `tsc` clean; purity + secret scans (tree + history) passed |
| rc4 nextWakeAt | core 120 (adds nextWakeAt test), server 5, ui 16, selfhost 17, cli/sdk 21, python 11 (190 total); smoke 18/18; browser e2e 16/16; `tsc` clean; purity + secret scans (tree + history) passed |
