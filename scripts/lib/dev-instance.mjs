// Start a throwaway local cronlatch with `wrangler dev` (real workerd, Durable Object, alarms).
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const root = resolve(import.meta.dirname, "../..");
export const ADMIN_TOKEN = "smoke-admin-token-0123456789abcdef";

export async function startInstance({ withUi = false, port = 8790 + Math.floor(Math.random() * 100), vars = {}, secrets = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cronlatch-dev-"));
  const config = {
    name: "cronlatch-local",
    main: join(root, "packages/selfhost/src/index.ts"),
    compatibility_date: "2026-11-01",
    durable_objects: { bindings: [{ name: "CRONLATCH", class_name: "CronlatchDO" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["CronlatchDO"] }],
    // PUBLIC_URL uses "localhost" so that 127.0.0.1 targets are not treated as the instance itself.
    vars: { ALLOW_PRIVATE_TARGETS: "true", PUBLIC_URL: `http://localhost:${port}`, ...vars },
  };
  if (withUi) {
    const ui = join(root, "packages/ui/dist");
    if (!existsSync(join(ui, "index.html"))) throw new Error("build the UI first: npm run build -w @cronlatch/ui");
    config.assets = { directory: ui, binding: "ASSETS", not_found_handling: "single-page-application", run_worker_first: ["/", "/api/*", "/ping/*", "/badge/*", "/auth/*", "/healthz"] };
  }
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify(config, null, 2));
  writeFileSync(join(dir, ".dev.vars"), Object.entries({ ADMIN_TOKEN, ENCRYPTION_KEY: "smoke-encryption-key-0123456789", ...secrets }).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  const child = spawn(join(root, "node_modules/.bin/wrangler"), ["dev", "--config", join(dir, "wrangler.json"), "--port", String(port), "--ip", "127.0.0.1", "--persist-to", join(dir, "state")], {
    cwd: dir, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const stop = () => { try { process.kill(-child.pid, "SIGTERM"); } catch {} };
  process.on("exit", stop);
  const base = `http://127.0.0.1:${port}`;
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    try { await fetch(`${base}/healthz`); return { base, port, stop, log: () => log }; } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  stop();
  throw new Error(`wrangler dev did not start:\n${log.slice(-3000)}`);
}
