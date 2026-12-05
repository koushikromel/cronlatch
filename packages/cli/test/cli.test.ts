import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cli, parseDuration, parseRunArgs, runWrapped } from "../src/cli";
import { buildWorkerConfig, deploy, nodeSupportsCf, type Manifest } from "../src/deploy";

const received: { url: string; method: string; body: string }[] = [];
let server: Server;
let base = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { received.push({ url: req.url!, method: req.method!, body }); res.end("OK"); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());
beforeEach(() => { received.length = 0; process.env.CRONLATCH_CONFIG_DIR = mkdtempSync(join(tmpdir(), "cl-cfg-")); delete process.env.CRONLATCH_CF; });

describe("argument parsing", () => {
  it("parses durations", () => {
    expect(parseDuration("90s")).toBe(90);
    expect(parseDuration("15m")).toBe(900);
    expect(parseDuration("6h")).toBe(21600);
    expect(parseDuration("1d")).toBe(86400);
    expect(parseDuration("2 days")).toBe(172800);
    expect(parseDuration("1.5h")).toBe(5400);
    expect(() => parseDuration("soon")).toThrow(/invalid duration/);
  });
  it("run options stop at -- or the first command word", () => {
    expect(parseRunArgs(["--url", "u", "--", "ls", "-la"])).toEqual({ url: "u", noStart: false, command: ["ls", "-la"] });
    expect(parseRunArgs(["--url=u", "--no-start", "ls", "-la", "--url", "x"])).toEqual({ url: "u", noStart: true, command: ["ls", "-la", "--url", "x"] });
    expect(() => parseRunArgs(["--bogus", "ls"])).toThrow(/unknown option/);
  });
  it("exits 64 on usage errors", async () => {
    expect(await cli(["nope"])).toBe(64);
    expect(await cli(["monitors"])).toBe(64); // no instance configured
    expect(await cli(["run", "--url", "x"])).toBe(64);
  });
});

describe("run wrapper", () => {
  it("sends start, mirrors the exit code, and reports the output tail", async () => {
    const code = await runWrapped(`${base}/ping/k`, ["sh", "-c", "echo backing up; echo oops >&2; exit 3"]);
    expect(code).toBe(3);
    expect(received.map((r) => r.url)).toEqual(["/ping/k/start", "/ping/k/3"]);
    expect(received[1]!.method).toBe("POST");
    expect(received[1]!.body).toContain("backing up");
    expect(received[1]!.body).toContain("oops");
    expect(received[1]!.body).toMatch(/exit 3 after \d+\.\ds/);
  });
  it("reports 127 when the command cannot start, and supports --no-start", async () => {
    const code = await runWrapped(`${base}/ping/k`, ["definitely-not-a-command-xyz"], { start: false });
    expect(code).toBe(127);
    expect(received.map((r) => r.url)).toEqual(["/ping/k/127"]);
  });
  it("ping command maps signals", async () => {
    expect(await cli(["ping", `${base}/ping/k`])).toBe(0);
    expect(await cli(["ping", `${base}/ping/k`, "fail", "--body", "bad"])).toBe(0);
    expect(await cli(["ping", `${base}/ping/k`, "0"])).toBe(0);
    expect(received.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /ping/k", "POST /ping/k/fail", "GET /ping/k/0"]);
  });
});

describe("deploy", () => {
  const fakeCf = (behaviour: "ok" | "fail") => {
    const dir = mkdtempSync(join(tmpdir(), "fake-cf-"));
    const log = join(dir, "calls.jsonl");
    const script = join(dir, "cf.mjs");
    writeFileSync(script, `
      import { appendFileSync, readFileSync, existsSync, statSync } from "node:fs";
      import { join } from "node:path";
      const args = process.argv.slice(2);
      const out = join(process.cwd(), ".cloudflare/output/v1");
      const worker = join(out, "workers/default");
      const sf = args.includes("--secrets-file") ? args[args.indexOf("--secrets-file") + 1] : null;
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({
        args, root: JSON.parse(readFileSync(join(out, "config.json"), "utf8")), config: JSON.parse(readFileSync(join(worker, "worker.config.json"), "utf8")),
        secrets: sf ? JSON.parse(readFileSync(sf, "utf8")) : null, secretsMode: sf ? (statSync(sf).mode & 0o777) : null,
        hasWorker: existsSync(join(worker, "bundle/worker.js")), hasUi: existsSync(join(worker, "assets/index.html")),
      }) + "\\n");
      ${behaviour === "ok" ? `console.log("Deployed cronlatch triggers\\n  https://cronlatch.someone.workers.dev");` : `console.error("✘ [ERROR] Authentication error"); process.exit(1);`}
    `);
    process.env.CRONLATCH_CF = `${process.execPath} ${script}`;
    return () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  };
  const opts = { name: "cronlatch", dryRun: false, vars: {}, secrets: {}, emailBinding: false, upgrade: false, log: () => {} };

  it("first deploy generates credentials, sends them once, and saves them privately", async () => {
    const calls = fakeCf("ok");
    const r = await deploy(opts);
    expect(r.generated).toBe(true);
    expect(r.url).toBe("https://cronlatch.someone.workers.dev");
    const [c, c2] = calls();
    expect(c.hasWorker && c.hasUi).toBe(true);
    expect(c.args.slice(0, 2)).toEqual(["deploy", "--prebuilt"]);
    expect(c.root.buildContext.isPreview).toBe(false);
    expect(c.config.env.PUBLIC_URL).toBeUndefined();
    // follow-up deploy sets PUBLIC_URL once the workers.dev URL is known, without resending secrets
    expect(c2.config.env.PUBLIC_URL).toEqual({ type: "text", value: "https://cronlatch.someone.workers.dev" });
    expect(c2.secrets).toBeNull();
    expect(calls()).toHaveLength(2);
    expect(c.args).toContain("--secrets-file");
    expect(c.secretsMode).toBe(0o600);
    expect(c.secrets.ADMIN_TOKEN).toBe(r.state.adminToken);
    expect(c.secrets.ADMIN_TOKEN.length).toBeGreaterThanOrEqual(40);
    expect(c.secrets.ENCRYPTION_KEY.length).toBeGreaterThanOrEqual(40);
    // every uploaded secret is declared as a binding (`cf deploy` uploads declared keys only)
    for (const k of Object.keys(c.secrets)) expect(c.config.env[k]).toEqual({ type: "secret" });
    expect(c.config).toMatchObject({
      name: "cronlatch", workersDev: true, assets: { notFoundHandling: "single-page-application" },
      env: { ASSETS: { type: "assets" }, CRONLATCH: { type: "durable-object", worker: "cronlatch", exportName: "CronlatchDO" } },
      exports: { CronlatchDO: { type: "durable-object", storage: "sqlite" } },
      manifest: { type: "complete", mainModule: "worker.js" },
    });
    const statePath = join(process.env.CRONLATCH_CONFIG_DIR!, "instances", "cronlatch.json");
    expect(statSync(statePath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({ url: r.url, adminToken: r.state.adminToken, encryptionKey: r.state.encryptionKey });
    expect(JSON.parse(readFileSync(join(process.env.CRONLATCH_CONFIG_DIR!, "config.json"), "utf8"))).toEqual({ url: r.url, token: r.state.adminToken });
  });

  it("redeploys and upgrades keep the same credentials and don't resend them", async () => {
    const calls = fakeCf("ok");
    const first = await deploy(opts);
    const second = await deploy({ ...opts, upgrade: true, secrets: { RESEND_API_KEY: "re_123" }, vars: { LIMIT_MAX_MONITORS: "50" } });
    expect(second.generated).toBe(false);
    expect(second.state.encryptionKey).toBe(first.state.encryptionKey);
    const up = calls()[2];
    expect(up.secrets).toEqual({ RESEND_API_KEY: "re_123" });
    expect(up.config.env.RESEND_API_KEY).toEqual({ type: "secret" });
    expect(up.config.env.PUBLIC_URL.value).toBe(first.url);
    const third = await deploy({ ...opts, upgrade: true });
    expect(third.state.adminToken).toBe(first.state.adminToken);
    expect(calls()).toHaveLength(4);
    expect(calls()[3].args).not.toContain("--secrets-file");
    // `cf` replaces the declared bindings, so earlier extras are declared again (values stay on the Worker)
    expect(calls()[3].config.env).toMatchObject({ RESEND_API_KEY: { type: "secret" }, LIMIT_MAX_MONITORS: { type: "text", value: "50" }, ADMIN_TOKEN: { type: "secret" } });
  });

  it("--force reaches cf; a dry run passes --dry-run and saves nothing", async () => {
    const calls = fakeCf("ok");
    await deploy({ ...opts, dryRun: true, force: true });
    expect(calls()[0].args).toEqual(expect.arrayContaining(["deploy", "--prebuilt", "--dry-run", "--force"]));
  });

  it("upgrade without a saved instance fails clearly; a failed first deploy saves nothing", async () => {
    fakeCf("fail");
    await expect(deploy({ ...opts, upgrade: true })).rejects.toThrow(/no saved instance/);
    await expect(deploy(opts)).rejects.toThrow(/cf exited with code 1.*discarded.*cf auth login/);
    expect(existsSync(join(process.env.CRONLATCH_CONFIG_DIR!, "instances", "cronlatch.json"))).toBe(false);
  });

  it("rejects invalid worker names", async () => {
    await expect(deploy({ ...opts, name: "Bad_Name" })).rejects.toThrow(/invalid worker name/);
  });

  it("custom domains add a domain and PUBLIC_URL; email adds the send-email binding; --name retargets the Durable Object", () => {
    const manifest: Manifest = { version: "0.1.0", worker: { name: "cronlatch", compatibilityDate: "2026-11-01", env: { CRONLATCH: { type: "durable-object", worker: "cronlatch", exportName: "CronlatchDO" }, ADMIN_TOKEN: { type: "secret" } }, exports: { CronlatchDO: { type: "durable-object", storage: "sqlite" } } } };
    const cfg = buildWorkerConfig(manifest, { name: "cl", publicUrl: "https://cron.example.com/", vars: { LIMIT_MAX_MONITORS: "50" }, emailBinding: true }) as any;
    expect(cfg).toMatchObject({ name: "cl", domains: ["cron.example.com"], env: { LIMIT_MAX_MONITORS: { type: "text", value: "50" }, PUBLIC_URL: { type: "text", value: "https://cron.example.com" }, EMAIL: { type: "send-email" }, CRONLATCH: { worker: "cl" } } });
    const plain = buildWorkerConfig(manifest, { name: "cl", vars: {}, emailBinding: false });
    expect(plain).not.toHaveProperty("domains");
    expect(buildWorkerConfig(manifest, { name: "cl", publicUrl: "https://cl.me.workers.dev", vars: {}, emailBinding: false })).not.toHaveProperty("domains");
  });

  it("knows which Node.js releases cf supports", () => {
    for (const v of ["22.23.0", "22.30.1", "24.22.0", "24.30.0", "26.12.0", "27.0.0"]) expect(nodeSupportsCf(v), v).toBe(true);
    for (const v of ["18.20.0", "22.12.0", "22.22.9", "23.5.0", "24.21.9", "25.1.0", "26.11.0"]) expect(nodeSupportsCf(v), v).toBe(false);
  });

  it("validates the real bundle with the real cf (--dry-run, no account needed)", () => {
    const bin = resolve(import.meta.dirname, "../dist/bin.js");
    if (!existsSync(bin)) throw new Error("build the package first (npm run build -w cronlatch)");
    const env = { ...process.env, CRONLATCH_CF: "", CF_SEND_TELEMETRY: "false" } as NodeJS.ProcessEnv;
    delete env.CLOUDFLARE_API_TOKEN;
    const r = spawnSync(process.execPath, [bin, "deploy", "--dry-run", "--name", "cronlatch-ci"], { encoding: "utf8", env, cwd: resolve(import.meta.dirname, "../../..") });
    expect(r.stdout + r.stderr).toContain("env.CRONLATCH (CronlatchDO");
    expect(r.stdout).toContain("Dry run OK");
    expect(r.status).toBe(0);
    expect(existsSync(join(process.env.CRONLATCH_CONFIG_DIR!, "instances", "cronlatch-ci.json"))).toBe(false);
  });
});
