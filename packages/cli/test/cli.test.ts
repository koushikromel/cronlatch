import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cli, parseDuration, parseRunArgs, runWrapped } from "../src/cli";
import { buildWranglerConfig, deploy } from "../src/deploy";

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
beforeEach(() => { received.length = 0; process.env.CRONLATCH_CONFIG_DIR = mkdtempSync(join(tmpdir(), "cl-cfg-")); delete process.env.CRONLATCH_WRANGLER; });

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
  const fakeWrangler = (behaviour: "ok" | "fail") => {
    const dir = mkdtempSync(join(tmpdir(), "fake-wrangler-"));
    const log = join(dir, "calls.jsonl");
    const script = join(dir, "wrangler.mjs");
    writeFileSync(script, `
      import { appendFileSync, readFileSync, existsSync, statSync } from "node:fs";
      import { join, dirname } from "node:path";
      const args = process.argv.slice(2);
      const cfgPath = args[args.indexOf("--config") + 1];
      const sf = args.includes("--secrets-file") ? args[args.indexOf("--secrets-file") + 1] : null;
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({
        args, config: JSON.parse(readFileSync(cfgPath, "utf8")),
        secrets: sf ? JSON.parse(readFileSync(sf, "utf8")) : null, secretsMode: sf ? (statSync(sf).mode & 0o777) : null,
        hasWorker: existsSync(join(dirname(cfgPath), "worker.js")), hasUi: existsSync(join(dirname(cfgPath), "ui", "index.html")),
      }) + "\\n");
      ${behaviour === "ok" ? `console.log("Deployed cronlatch triggers\\n  https://cronlatch.someone.workers.dev");` : `console.error("✘ [ERROR] Authentication error"); process.exit(1);`}
    `);
    process.env.CRONLATCH_WRANGLER = `${process.execPath} ${script}`;
    return () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  };
  const opts = { name: "cronlatch", dryRun: false, vars: {}, secrets: {}, emailBinding: false, upgrade: false, log: () => {} };

  it("first deploy generates credentials, sends them once, and saves them privately", async () => {
    const calls = fakeWrangler("ok");
    const r = await deploy(opts);
    expect(r.generated).toBe(true);
    expect(r.url).toBe("https://cronlatch.someone.workers.dev");
    const [c, c2] = calls();
    expect(c.hasWorker && c.hasUi).toBe(true);
    expect(c.config.vars?.PUBLIC_URL).toBeUndefined();
    // follow-up deploy sets PUBLIC_URL once the workers.dev URL is known, without resending secrets
    expect(c2.config.vars).toEqual({ PUBLIC_URL: "https://cronlatch.someone.workers.dev" });
    expect(c2.secrets).toBeNull();
    expect(calls()).toHaveLength(2);
    expect(c.args).toContain("--secrets-file");
    expect(c.secretsMode).toBe(0o600);
    expect(c.secrets.ADMIN_TOKEN).toBe(r.state.adminToken);
    expect(c.secrets.ADMIN_TOKEN.length).toBeGreaterThanOrEqual(40);
    expect(c.secrets.ENCRYPTION_KEY.length).toBeGreaterThanOrEqual(40);
    expect(c.config).toMatchObject({ name: "cronlatch", main: "worker.js", no_bundle: true, keep_vars: true, assets: { directory: "ui", binding: "ASSETS", not_found_handling: "single-page-application" } });
    const statePath = join(process.env.CRONLATCH_CONFIG_DIR!, "instances", "cronlatch.json");
    expect(statSync(statePath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({ url: r.url, adminToken: r.state.adminToken, encryptionKey: r.state.encryptionKey });
    expect(JSON.parse(readFileSync(join(process.env.CRONLATCH_CONFIG_DIR!, "config.json"), "utf8"))).toEqual({ url: r.url, token: r.state.adminToken });
  });

  it("redeploys and upgrades keep the same credentials and don't resend them", async () => {
    const calls = fakeWrangler("ok");
    const first = await deploy(opts);
    const second = await deploy({ ...opts, upgrade: true, secrets: { RESEND_API_KEY: "re_123" } });
    expect(second.generated).toBe(false);
    expect(second.state.encryptionKey).toBe(first.state.encryptionKey);
    const up = calls()[2];
    expect(up.secrets).toEqual({ RESEND_API_KEY: "re_123" });
    expect(up.config.vars).toEqual({ PUBLIC_URL: first.url });
    const third = await deploy({ ...opts, upgrade: true });
    expect(third.state.adminToken).toBe(first.state.adminToken);
    expect(calls()).toHaveLength(4);
    expect(calls()[3].args).not.toContain("--secrets-file");
  });

  it("upgrade without a saved instance fails clearly; a failed first deploy saves nothing", async () => {
    fakeWrangler("fail");
    await expect(deploy({ ...opts, upgrade: true })).rejects.toThrow(/no saved instance/);
    await expect(deploy(opts)).rejects.toThrow(/wrangler exited with code 1.*discarded/);
    expect(existsSync(join(process.env.CRONLATCH_CONFIG_DIR!, "instances", "cronlatch.json"))).toBe(false);
  });

  it("rejects invalid worker names", async () => {
    await expect(deploy({ ...opts, name: "Bad_Name" })).rejects.toThrow(/invalid worker name/);
  });

  it("custom domains add a route and PUBLIC_URL; email adds the send_email binding", () => {
    const manifest = { version: "0.1.0", compatibility_date: "2026-11-01", durable_objects: {}, migrations: [], assets: { not_found_handling: "single-page-application", run_worker_first: ["/api/*"] } };
    const cfg = buildWranglerConfig(manifest, { name: "cl", publicUrl: "https://cron.example.com/", vars: { LIMIT_MAX_MONITORS: "50" }, emailBinding: true });
    expect(cfg).toMatchObject({ vars: { LIMIT_MAX_MONITORS: "50", PUBLIC_URL: "https://cron.example.com" }, routes: [{ pattern: "cron.example.com", custom_domain: true }], send_email: [{ name: "EMAIL" }] });
    expect(buildWranglerConfig(manifest, { name: "cl", vars: {}, emailBinding: false })).not.toHaveProperty("routes");
  });

  it("validates the real bundle with the real wrangler (--dry-run, no account needed)", () => {
    const bin = resolve(import.meta.dirname, "../dist/bin.js");
    if (!existsSync(bin)) throw new Error("build the package first (npm run build -w cronlatch)");
    const r = spawnSync(process.execPath, [bin, "deploy", "--dry-run", "--name", "cronlatch-ci"], { encoding: "utf8", env: { ...process.env, CRONLATCH_WRANGLER: "" }, cwd: resolve(import.meta.dirname, "../../..") });
    expect(r.stdout + r.stderr).toContain("env.CRONLATCH (CronlatchDO)");
    expect(r.stdout).toContain("Dry run OK");
    expect(r.status).toBe(0);
    expect(existsSync(join(process.env.CRONLATCH_CONFIG_DIR!, "instances", "cronlatch-ci.json"))).toBe(false);
  });
});
