// Build the publishable `cronlatch` package: dist/index.js (SDK), dist/bin.js (CLI),
// dist/*.d.ts, and dist/selfhost (the prebuilt self-host Worker that `deploy` ships).
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const here = resolve(import.meta.dirname, "..");
const dist = join(here, "dist");
rmSync(dist, { recursive: true, force: true });

const common = { bundle: true, format: "esm", target: "node18", legalComments: "none", logLevel: "warning" };
await build({ ...common, entryPoints: [join(here, "src/index.ts")], outfile: join(dist, "index.js"), platform: "neutral" });
await build({ ...common, entryPoints: [join(here, "src/bin.ts")], outfile: join(dist, "bin.js"), platform: "node" });
chmodSync(join(dist, "bin.js"), 0o755);

writeFileSync(join(here, "tsconfig.build.json"), JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, outDir: "dist", rootDir: "src" }, include: ["src/index.ts"] }, null, 2));
try {
  execFileSync(process.execPath, [resolve(here, "../../node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], { cwd: here, stdio: "inherit" });
} finally {
  rmSync(join(here, "tsconfig.build.json"));
}

const bundle = resolve(here, "../selfhost/dist");
if (!existsSync(join(bundle, "worker.js"))) throw new Error("self-host bundle missing: run `npm run build -w @cronlatch/selfhost` first");
cpSync(bundle, join(dist, "selfhost"), { recursive: true });
cpSync(resolve(here, "../../LICENSE"), join(dist, "selfhost", "LICENSE"));
writeFileSync(join(dist, "selfhost", "NOTICE"), "The files in this directory are the cronlatch server (a separate program from this MIT-licensed CLI),\nlicensed under the GNU Affero General Public License v3.0 or later. See LICENSE. Source: https://github.com/koushikromel/cronlatch\n");
console.log("cronlatch package built: dist/index.js, dist/bin.js, dist/*.d.ts, dist/selfhost/");
