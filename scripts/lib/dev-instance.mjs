// Start a throwaway local cronlatch with `cf dev` (real workerd, Durable Object, alarms).
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cfBin, linkTools } from "./cf.mjs";

export const root = resolve(import.meta.dirname, "../..");
export const ADMIN_TOKEN = "smoke-admin-token-0123456789abcdef";

/** A port nothing is listening on right now (other processes on the machine may hold nearby ports). */
export function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => res(port)); });
  });
}

export async function startInstance({ withUi = false, port, vars = {} } = {}) {
  port ??= await freePort();
  const dir = mkdtempSync(join(tmpdir(), "cronlatch-dev-"));
  // PUBLIC_URL uses "localhost" so that 127.0.0.1 targets are not treated as the instance itself.
  const text = { ALLOW_PRIVATE_TARGETS: "true", PUBLIC_URL: `http://localhost:${port}`, ...vars };
  const ui = join(root, "packages/ui/dist");
  if (withUi && !existsSync(join(ui, "index.html"))) throw new Error("build the UI first: npm run build -w @cronlatch/ui");
  const config = `import { bindings, defineConfig, exports } from "cf/config";
export default defineConfig({
  worker: {
    name: "cronlatch-local",
    compatibilityDate: "2026-11-01",
    entrypoint: ${JSON.stringify(join(root, "packages/selfhost/src/index.ts"))},
    env: {
      ADMIN_TOKEN: bindings.secret(),
      ENCRYPTION_KEY: bindings.secret(),
      CRONLATCH: bindings.durableObject({ worker: "cronlatch-local", exportName: "CronlatchDO" }),
      ${Object.entries(text).map(([k, v]) => `${k}: bindings.text(${JSON.stringify(v)}),`).join("\n      ")}
      ${withUi ? "ASSETS: bindings.assets()," : ""}
    },
    ${withUi ? `assets: { notFoundHandling: "single-page-application", runWorkerFirst: ["/api/*", "/ping/*", "/badge/*", "/auth/*", "/healthz"] },` : ""}
    exports: { CronlatchDO: exports.durableObject({ storage: "sqlite" }) },
  },
});
`;
  writeFileSync(join(dir, "cloudflare.config.ts"), config);
  writeFileSync(join(dir, "wrangler.config.ts"), `import { defineWranglerConfig } from "wrangler/experimental-config";
export default defineWranglerConfig(${JSON.stringify(withUi ? { assetsDirectory: ui } : {})});
`);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "cronlatch-dev", private: true, type: "module", devDependencies: { cf: "*", wrangler: "*" } }));
  writeFileSync(join(dir, ".dev.vars"), `ADMIN_TOKEN=${ADMIN_TOKEN}\nENCRYPTION_KEY=smoke-encryption-key-0123456789\n`);
  linkTools(dir);
  const child = spawn(process.execPath, [cfBin(), "dev", "--", "--port", String(port), "--ip", "127.0.0.1"], {
    cwd: dir, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CF_SEND_TELEMETRY: "false", WRANGLER_SEND_METRICS: "false", CI: "1" },
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const stop = () => { try { process.kill(-child.pid, "SIGTERM"); } catch {} };
  process.on("exit", stop);
  const base = `http://127.0.0.1:${port}`;
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    try { if ((await fetch(`${base}/healthz`)).ok) return { base, port, stop, log: () => log }; } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  stop();
  throw new Error(`cf dev did not start:\n${log.slice(-3000)}`);
}
