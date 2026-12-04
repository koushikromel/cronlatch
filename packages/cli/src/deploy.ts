// SPDX-License-Identifier: MIT
// `cronlatch deploy` / `cronlatch upgrade`: ship the prebuilt self-host bundle to the
// user's own Cloudflare account with wrangler. Secrets are generated locally, sent once
// with `wrangler deploy --secrets-file`, and kept in the user's config directory.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { instancePath, loadInstance, saveConfig, saveInstance, type InstanceState } from "./config";

export interface DeployOptions {
  name: string;
  dryRun: boolean;
  /** Custom domain / public URL, e.g. https://cron.example.com */
  publicUrl?: string;
  accountId?: string;
  /** Extra plain-text vars (LIMIT_MAX_MONITORS=…, EMAIL_FROM=…). */
  vars: Record<string, string>;
  /** Extra secrets (RESEND_API_KEY=…). */
  secrets: Record<string, string>;
  /** Add a Cloudflare Email Sending binding named EMAIL. */
  emailBinding: boolean;
  /** upgrade: never generate new credentials. */
  upgrade: boolean;
  log(msg: string): void;
}

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** URL-safe random token. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function locateBundle(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.CRONLATCH_BUNDLE_DIR,
    join(here, "selfhost"), // published package: dist/selfhost next to dist/cli.js
    resolve(here, "../../selfhost/dist"), // monorepo: packages/cli/{src,dist} -> packages/selfhost/dist
  ].filter(Boolean) as string[];
  const found = candidates.find((d) => existsSync(join(d, "worker.js")) && existsSync(join(d, "manifest.json")));
  if (!found) throw new Error("self-host bundle not found. In the repo, run `npm run build` first.");
  return found;
}

export function wranglerCommand(): string[] {
  if (process.env.CRONLATCH_WRANGLER) return process.env.CRONLATCH_WRANGLER.split(" ");
  for (const from of [join(process.cwd(), "noop.js"), fileURLToPath(import.meta.url)]) {
    try {
      // wrangler's "exports" hide bin/, so resolve package.json and use its "bin" entry.
      const pkgPath = createRequire(from).resolve("wrangler/package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string; bin: Record<string, string> };
      if (Number(pkg.version.split(".")[0]) >= 4 && pkg.bin.wrangler) return [process.execPath, join(dirname(pkgPath), pkg.bin.wrangler)];
    } catch { /* not installed here */ }
  }
  return [process.platform === "win32" ? "npx.cmd" : "npx", "--yes", "wrangler@4"];
}

interface Manifest { version: string; compatibility_date: string; durable_objects: unknown; migrations: unknown; assets: { not_found_handling: string; run_worker_first: string[] } }

export function buildWranglerConfig(manifest: Manifest, o: Pick<DeployOptions, "name" | "publicUrl" | "vars" | "emailBinding">): Record<string, unknown> {
  const vars: Record<string, string> = { ...o.vars };
  if (o.publicUrl) vars.PUBLIC_URL = o.publicUrl.replace(/\/+$/, "");
  const cfg: Record<string, unknown> = {
    name: o.name,
    main: "worker.js",
    compatibility_date: manifest.compatibility_date,
    no_bundle: true,
    find_additional_modules: false,
    workers_dev: true,
    observability: { enabled: true },
    assets: { directory: "ui", binding: "ASSETS", ...manifest.assets },
    durable_objects: manifest.durable_objects,
    migrations: manifest.migrations,
    // Keep variables set in the dashboard unless we set them here.
    keep_vars: true,
  };
  if (Object.keys(vars).length) cfg.vars = vars;
  if (o.emailBinding) cfg.send_email = [{ name: "EMAIL" }];
  if (o.publicUrl) {
    const host = new URL(o.publicUrl).hostname;
    if (!host.endsWith(".workers.dev")) cfg.routes = [{ pattern: host, custom_domain: true }];
  }
  return cfg;
}

function run(cmd: string[], cwd: string, env: NodeJS.ProcessEnv, log: (s: string) => void): Promise<{ code: number; output: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd, env, stdio: ["inherit", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d: Buffer) => { output += d; process.stdout.write(d); });
    child.stderr.on("data", (d: Buffer) => { output += d; process.stderr.write(d); });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code: code ?? 1, output }));
    void log;
  });
}

export async function deploy(o: DeployOptions): Promise<{ state: InstanceState; url: string | null; generated: boolean }> {
  if (!NAME_RE.test(o.name)) throw new Error(`invalid worker name "${o.name}": use lowercase letters, digits and dashes`);
  if (!process.env.CRONLATCH_WRANGLER) {
    const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
    if (major < 22 || (major === 22 && minor < 12)) throw new Error(`deploying needs Node.js 22.12 or newer (wrangler 4 requires it); this is ${process.versions.node}. The rest of the CLI works on Node.js 18.18+.`);
  }
  const bundle = locateBundle();
  const manifest = JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8")) as Manifest;

  let state = loadInstance(o.name);
  let generated = false;
  if (!state) {
    if (o.upgrade) throw new Error(`no saved instance "${o.name}" (looked in ${instancePath(o.name)}). Use \`cronlatch deploy\` for a first install.`);
    state = { name: o.name, url: null, adminToken: randomToken(32), encryptionKey: randomToken(32), createdAt: new Date().toISOString(), lastDeployAt: null, version: null };
    generated = true;
  }
  const publicUrl = o.publicUrl ?? state.url ?? undefined;

  const dir = mkdtempSync(join(tmpdir(), "cronlatch-deploy-"));
  const env = { ...process.env, ...(o.accountId ? { CLOUDFLARE_ACCOUNT_ID: o.accountId } : {}) };
  const once = async (url: string | undefined, secrets: Record<string, string>) => {
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify(buildWranglerConfig(manifest, { ...o, publicUrl: url }), null, 2));
    const args = ["deploy", "--config", join(dir, "wrangler.json")];
    if (Object.keys(secrets).length) {
      writeFileSync(join(dir, "secrets.json"), JSON.stringify(secrets), { mode: 0o600 });
      args.push("--secrets-file", join(dir, "secrets.json"));
    }
    if (o.dryRun) args.push("--dry-run", "--outdir", join(dir, "out"));
    try { return await run([...wranglerCommand(), ...args], dir, env, o.log); }
    finally { rmSync(join(dir, "secrets.json"), { force: true }); }
  };
  try {
    cpSync(join(bundle, "worker.js"), join(dir, "worker.js"));
    cpSync(join(bundle, "ui"), join(dir, "ui"), { recursive: true });
    // Credentials go up only when new (first install) or when extra secrets are given;
    // otherwise existing secrets on the Worker are left untouched.
    const secrets: Record<string, string> = { ...o.secrets };
    if (generated) Object.assign(secrets, { ADMIN_TOKEN: state.adminToken, ENCRYPTION_KEY: state.encryptionKey });
    o.log(`${o.dryRun ? "Checking" : "Deploying"} cronlatch ${manifest.version} as Worker "${o.name}"…`);
    const r = await once(publicUrl, secrets);
    if (r.code !== 0) throw new Error(`wrangler exited with code ${r.code}. Nothing was saved${generated ? "; the generated credentials were discarded" : ""}.`);
    const url = publicUrl ?? r.output.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0] ?? null;
    if (!o.dryRun) {
      state = { ...state, url, lastDeployAt: new Date().toISOString(), version: manifest.version };
      saveInstance(state);
      if (url) saveConfig({ url, token: state.adminToken });
      // First install on workers.dev: the URL is only known now. Set PUBLIC_URL so alerts link
      // to the dashboard and jobs can't target the instance itself.
      if (url && !publicUrl) {
        o.log(`Setting PUBLIC_URL to ${url}…`);
        const again = await once(url, {});
        if (again.code !== 0) o.log("Warning: could not set PUBLIC_URL. Run `cronlatch upgrade` to retry; everything else is deployed.");
      }
    }
    return { state, url, generated };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
