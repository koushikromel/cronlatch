// `node scripts/cf.mjs <args>`: run `cf` in this package (see ../../../scripts/lib/cf.mjs for why).
import { fileURLToPath } from "node:url";
import { runCf } from "../../../scripts/lib/cf.mjs";

process.exit(await runCf(process.argv.slice(2), { cwd: fileURLToPath(new URL("..", import.meta.url)) }));
