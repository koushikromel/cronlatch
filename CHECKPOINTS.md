# Checkpoints

Each milestone commit is made only after its full test suite passes.

| Milestone | Tests at commit |
|---|---|
| M1 core engine | @cronlatch/core: 108 passed (5 files), `tsc` clean, purity check passed |
| M2 server + API | core 108, server 3, selfhost 17 (128 total); `wrangler dev` smoke 13/13 (alarm-driven alerts + scheduled job on real workerd); `tsc` clean; purity passed |
