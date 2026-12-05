// SPDX-License-Identifier: MIT
// `cronlatch deploy` / `cronlatch upgrade`: ship the prebuilt self-host bundle to the
// user's own Cloudflare account with Cloudflare's `cf` CLI (`cf deploy --prebuilt`). Secrets are
// generated locally, sent once with `--secrets-file`, and kept in the user's config directory.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  /** Pass `--force` to `cf deploy`: upload even when the Worker has changes made outside this CLI. */
  force?: boolean;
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

/** `cf` is in open beta; this is the release the deploy path was written and tested against. */
export const CF_PACKAGE = "cf@latest";

/** Node.js lines `cf` supports (its `engines`: ^22.23.0 || ^24.22.0 || ^26.12.0). */
export function nodeSupportsCf(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return (major === 22 && minor >= 23) || (major === 24 && minor >= 22) || (major === 26 && minor >= 12) || major > 26;
}

export function cfCommand(): string[] {
  if (process.env.CRONLATCH_CF) return process.env.CRONLATCH_CF.split(" ");
  for (const from of [join(process.cwd(), "noop.js"), fileURLToPath(import.meta.url)]) {
    try {
      const pkgPath = createRequire(from).resolve("cf/package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { bin?: string | Record<string, string> };
      const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.cf;
      if (bin) return [process.execPath, join(dirname(pkgPath), bin)];
    } catch { /* not installed here */ }
  }
  return [process.platform === "win32" ? "npx.cmd" : "npx", "--yes", CF_PACKAGE];
}

/** What `npm run build -w @cronlatch/selfhost` writes to dist/manifest.json: the Build Output worker description `cf build` produced from cloudflare.config.ts. */
export interface Manifest { version: string; worker: WorkerDescription }
interface WorkerDescription {
  name: string;
  compatibilityDate: string;
  assets?: Record<string, unknown>;
  observability?: Record<string, unknown>;
  env: Record<string, { type: string; [k: string]: unknown }>;
  exports?: Record<string, unknown>;
}

/** Build Output worker description (`workers/default/worker.config.json`) for this deployment. */
export function buildWorkerConfig(manifest: Manifest, o: Pick<DeployOptions, "name" | "publicUrl" | "vars" | "emailBinding"> & { secretNames?: string[] }): Record<string, unknown> {
  const vars: Record<string, string> = { ...o.vars };
  if (o.publicUrl) vars.PUBLIC_URL = o.publicUrl.replace(/\/+$/, "");
  const env: WorkerDescription["env"] = {};
  for (const [k, b] of Object.entries(manifest.worker.env)) {
    // Bindings that point at the shipped Worker's own exports follow the name chosen with --name.
    env[k] = b.type === "durable-object" && b.worker === manifest.worker.name ? { ...b, worker: o.name } : b;
  }
  for (const [k, v] of Object.entries(vars)) env[k] = { type: "text", value: v };
  // `cf deploy` uploads only the secrets that are declared as bindings.
  for (const k of o.secretNames ?? []) env[k] = { type: "secret" };
  if (o.emailBinding) env.EMAIL = { type: "send-email" };
  const cfg: Record<string, unknown> = {
    ...manifest.worker,
    name: o.name,
    workersDev: true,
    env,
    manifest: { type: "complete", mainModule: "worker.js", modules: { "worker.js": { type: "esm" } } },
  };
  if (o.publicUrl) {
    const host = new URL(o.publicUrl).hostname;
    if (!host.endsWith(".workers.dev")) cfg.domains = [host];
  }
  return cfg;
}

/** Lay the shipped bundle out as `cf` Build Output, so `cf deploy --prebuilt` needs no build tools. */
export function writeBuildOutput(dir: string, bundle: string, manifest: Manifest, o: Parameters<typeof buildWorkerConfig>[1]) {
  const root = join(dir, ".cloudflare", "output", "v1");
  const worker = join(root, "workers", "default");
  mkdirSync(join(worker, "bundle"), { recursive: true });
  writeFileSync(join(root, "config.json"), JSON.stringify({ producer: { name: "cronlatch", version: manifest.version }, buildContext: { isPreview: false } }));
  cpSync(join(bundle, "worker.js"), join(worker, "bundle", "worker.js"));
  cpSync(join(bundle, "ui"), join(worker, "assets"), { recursive: true });
  writeFileSync(join(worker, "worker.config.json"), JSON.stringify(buildWorkerConfig(manifest, o)));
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
  if (!process.env.CRONLATCH_CF && !nodeSupportsCf(process.versions.node)) {
    throw new Error(`deploying needs Node.js 22.23, 24.22 or 26.12 or newer (the cf CLI requires it); this is ${process.versions.node}. The rest of the CLI works on Node.js 18.18+.`);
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
  // `cf` replaces a Worker's bindings with the declared set, so extra variables and secret names given on an
  // earlier deploy are remembered (names only for secrets) and declared again; values stay on the Worker.
  const vars = { ...state.vars, ...o.vars };
  const secretNames = [...new Set([...(state.secretNames ?? []), ...Object.keys(o.secrets)])];

  const dir = mkdtempSync(join(tmpdir(), "cronlatch-deploy-"));
  const env = { CF_SEND_TELEMETRY: "false", ...process.env, ...(o.accountId ? { CLOUDFLARE_ACCOUNT_ID: o.accountId } : {}) };
  const once = async (url: string | undefined, secrets: Record<string, string>) => {
    rmSync(join(dir, ".cloudflare"), { recursive: true, force: true });
    writeBuildOutput(dir, bundle, manifest, { ...o, vars, publicUrl: url, secretNames: [...new Set([...secretNames, ...Object.keys(secrets)])] });
    const args = ["deploy", "--prebuilt"];
    if (Object.keys(secrets).length) {
      writeFileSync(join(dir, "secrets.json"), JSON.stringify(secrets), { mode: 0o600 });
      args.push("--secrets-file", join(dir, "secrets.json"));
    }
    if (o.dryRun) args.push("--dry-run");
    if (o.force) args.push("--force");
    try { return await run([...cfCommand(), ...args], dir, env, o.log); }
    finally { rmSync(join(dir, "secrets.json"), { force: true }); }
  };
  try {
    // Credentials go up only when new (first install) or when extra secrets are given;
    // otherwise existing secrets on the Worker are left untouched.
    const secrets: Record<string, string> = { ...o.secrets };
    if (generated) Object.assign(secrets, { ADMIN_TOKEN: state.adminToken, ENCRYPTION_KEY: state.encryptionKey });
    o.log(`${o.dryRun ? "Checking" : "Deploying"} cronlatch ${manifest.version} as Worker "${o.name}"…`);
    const r = await once(publicUrl, secrets);
    if (r.code !== 0) throw new Error(`cf exited with code ${r.code}. Nothing was saved${generated ? "; the generated credentials were discarded" : ""}. If cf asked you to sign in, run \`npx cf auth login\` (or set CLOUDFLARE_API_TOKEN) and try again.`);
    const url = publicUrl ?? r.output.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0] ?? null;
    if (!o.dryRun) {
      state = { ...state, url, lastDeployAt: new Date().toISOString(), version: manifest.version, vars, secretNames };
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
