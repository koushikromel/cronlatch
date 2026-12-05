// Run Cloudflare's `cf` CLI from this repo.
//
// `cf dev` / `cf build` look for `wrangler` only in the Worker package's own node_modules. In an npm
// workspace the copy is hoisted to the repository root, so `linkTools(dir)` links `cf` and `wrangler` into
// `<dir>/node_modules`, which also lets a throwaway directory run `cf` (see dev-instance.mjs).
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

function pkgDir(name) {
  return dirname(require.resolve(`${name}/package.json`));
}

export function cfBin() {
  const dir = pkgDir("cf");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  return join(dir, typeof pkg.bin === "string" ? pkg.bin : pkg.bin.cf);
}

export function linkTools(dir) {
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  for (const name of ["cf", "wrangler"]) {
    const link = join(dir, "node_modules", name);
    const target = pkgDir(name);
    if (existsSync(link) && !lstatSync(link).isSymbolicLink()) continue; // a real nested install
    rmSync(link, { force: true });
    symlinkSync(target, link, "dir");
  }
}

/** Run `cf <args>` in `cwd`; resolves with the exit code. */
export function runCf(args, { cwd, env = process.env, stdio = "inherit" } = {}) {
  linkTools(cwd);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cfBin(), ...args], { cwd, env: { CF_SEND_TELEMETRY: "false", ...env }, stdio });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}
