// SPDX-License-Identifier: MIT
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Cronlatch, CronlatchError, type Monitor, type MonitorInput } from "./client";
import { configPath, loadConfig, resolveTarget, saveConfig } from "./config";
import { deploy, randomToken } from "./deploy";
import { ping, signalUrl, type Signal } from "./ping";
import { VERSION } from "./index";

const HELP = `cronlatch ${VERSION} — cron jobs and heartbeat monitoring on your own Cloudflare account

Usage: cronlatch <command> [options]

Instance
  deploy [--name cronlatch] [--dry-run]   Deploy to your Cloudflare account (uses Cloudflare's cf CLI)
         [--url https://cron.example.com] [--var K=V] [--secret K=V] [--email-binding] [--force]
  upgrade [--name cronlatch] [--dry-run]  Update an instance you deployed, keeping its data and secrets
  login --url <url> --token <token>       Save the instance URL and an API token
  doctor                                  Check the connection, credentials and versions

Heartbeats
  ping <ping-url> [start|fail|<exit-code>] [--body <text>]
  run --url <ping-url> [--] <command> [args…]
                                          Run a command: sends start, then its exit code and the
                                          end of its output. Exits with the command's code.

Monitors (need --url/--token, CRONLATCH_URL/CRONLATCH_TOKEN, or \`cronlatch login\`)
  monitors [list] [--json]
  monitors show <id> [--json]
  monitors create --name <name> (--every <30m|6h|1d> | --cron "<expr>" [--tz <zone>])
                  [--job-url <url> [--method POST] [--body <text>]] [--grace <5m>] [--tag <t>]…
  monitors pause|resume|run|delete <id>
  export [--secrets] [-o file.json]
  import <file.json> [--keep-slugs]

Other
  version, help

Docs: https://github.com/koushikromel/cronlatch
`;

class UsageError extends Error {}

const out = (s = "") => process.stdout.write(s + "\n");
const err = (s: string) => process.stderr.write(s + "\n");

/** "90s", "15m", "6h", "1d", "1w" → seconds. */
export function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr|d|day|w|wk)?s?$/i.exec(s.trim());
  if (!m) throw new UsageError(`invalid duration "${s}" (examples: 90s, 15m, 6h, 1d)`);
  const mult: Record<string, number> = { s: 1, sec: 1, m: 60, min: 60, h: 3600, hr: 3600, d: 86400, day: 86400, w: 604800, wk: 604800 };
  return Math.round(Number(m[1]) * mult[(m[2] ?? "s").toLowerCase()]!);
}

function kv(list: string[] | undefined, what: string): Record<string, string> {
  const o: Record<string, string> = {};
  for (const item of list ?? []) {
    const i = item.indexOf("=");
    if (i < 1) throw new UsageError(`${what} must look like KEY=value (got "${item}")`);
    o[item.slice(0, i)] = item.slice(i + 1);
  }
  return o;
}

function client(flags: { url?: string; token?: string }): Cronlatch {
  const t = resolveTarget(flags);
  if (!t.url || !t.token) throw new UsageError("no instance configured. Use `cronlatch login --url … --token …`, set CRONLATCH_URL and CRONLATCH_TOKEN, or pass --url and --token.");
  return new Cronlatch({ url: t.url, token: t.token });
}

const ago = (ts: number | null) => {
  if (!ts) return "never";
  const s = Math.round((Date.now() - ts) / 1000);
  const a = Math.abs(s);
  const t = a < 60 ? `${a}s` : a < 3600 ? `${Math.round(a / 60)}m` : a < 86400 ? `${Math.round(a / 3600)}h` : `${Math.round(a / 86400)}d`;
  return s >= 0 ? `${t} ago` : `in ${t}`;
};

function table(rows: string[][]) {
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  for (const r of rows) out(r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]!))).join("  ").trimEnd());
}

/** Spawn a command, mirror its output, keep the tail, and report the result to a ping URL. */
export async function runWrapped(pingUrl: string, cmd: string[], opts: { start?: boolean; tailBytes?: number } = {}): Promise<number> {
  const started = Date.now();
  if (opts.start !== false) await ping(pingUrl, "start");
  const limit = opts.tailBytes ?? 10 * 1024;
  let tail = Buffer.alloc(0);
  const keep = (d: Buffer) => { tail = Buffer.concat([tail, d]); if (tail.length > limit * 2) tail = tail.subarray(tail.length - limit); };
  const code = await new Promise<number>((resolveCode) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: ["inherit", "pipe", "pipe"] });
    child.stdout.on("data", (d: Buffer) => { process.stdout.write(d); keep(d); });
    child.stderr.on("data", (d: Buffer) => { process.stderr.write(d); keep(d); });
    const fwd = (sig: NodeJS.Signals) => () => child.kill(sig);
    const onInt = fwd("SIGINT"), onTerm = fwd("SIGTERM");
    process.on("SIGINT", onInt); process.on("SIGTERM", onTerm);
    child.on("error", (e) => { keep(Buffer.from(`cronlatch: could not start ${cmd[0]}: ${e.message}\n`)); err(`cronlatch: could not start ${cmd[0]}: ${e.message}`); resolveCode(127); });
    child.on("close", (c, signal) => {
      process.off("SIGINT", onInt); process.off("SIGTERM", onTerm);
      const signals: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
      resolveCode(c ?? 128 + (signal ? signals[signal] ?? 1 : 1));
    });
  });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  // The summary goes last: the server keeps the end of the body.
  const body = `${tail.subarray(Math.max(0, tail.length - limit)).toString("utf8").replace(/\n?$/, "\n")}\n$ ${cmd.join(" ")}\nexit ${code} after ${secs}s`;
  const ok = await ping(pingUrl, Math.min(code, 255), { body });
  if (!ok) err("cronlatch: warning: could not report the result (the command itself finished).");
  return code;
}

/** `run` options end at `--` or at the first word that isn't one of ours. */
export function parseRunArgs(args: string[]): { url?: string; noStart: boolean; command: string[] } {
  let url: string | undefined;
  let noStart = false;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") { i++; break; }
    if (a === "--no-start") noStart = true;
    else if (a === "--url") url = args[++i];
    else if (a.startsWith("--url=")) url = a.slice(6);
    else if (a.startsWith("-")) throw new UsageError(`unknown option ${a} for run (put the command after --)`);
    else break;
  }
  return { url, noStart, command: args.slice(i) };
}

const common = { url: { type: "string" }, token: { type: "string" }, json: { type: "boolean" } } as const;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") { out(HELP); return 0; }
  if (cmd === "version" || cmd === "--version" || cmd === "-v") { out(VERSION); return 0; }

  switch (cmd) {
    case "ping": {
      const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { body: { type: "string" } } });
      const [url, sig] = positionals;
      if (!url) throw new UsageError("usage: cronlatch ping <ping-url> [start|fail|<exit-code>]");
      const signal: Signal = !sig || sig === "success" ? "success" : sig === "start" || sig === "fail" ? sig : /^\d{1,3}$/.test(sig) ? Number(sig) : (() => { throw new UsageError(`unknown signal "${sig}"`); })();
      const body = values.body === "-" ? readFileSync(0, "utf8") : values.body;
      const ok = await ping(url, signal, { body });
      if (!ok) { err(`cronlatch: ping to ${signalUrl(url, signal)} failed`); return 1; }
      return 0;
    }
    case "run": {
      const { url: urlFlag, noStart, command } = parseRunArgs(rest);
      const url = urlFlag ?? process.env.CRONLATCH_PING_URL;
      if (!url) throw new UsageError("usage: cronlatch run --url <ping-url> -- <command> [args…]  (or set CRONLATCH_PING_URL)");
      if (!command.length) throw new UsageError("no command given. Example: cronlatch run --url … -- ./backup.sh");
      return runWrapped(url, command, { start: !noStart });
    }
    case "login": {
      const { values } = parseArgs({ args: rest, options: { url: { type: "string" }, token: { type: "string" } } });
      if (!values.url || !values.token) throw new UsageError("usage: cronlatch login --url <instance-url> --token <api-token>");
      const c = new Cronlatch({ url: values.url, token: values.token });
      const meta = await c.meta();
      if (!meta.authenticated) { err("cronlatch: the server rejected that token."); return 1; }
      saveConfig({ url: c.url, token: values.token });
      out(`Logged in to ${c.url} (cronlatch ${meta.version}). Saved to ${configPath()}`);
      return 0;
    }
    case "doctor": return doctor(rest);
    case "monitors": case "monitor": case "ls": return monitorsCmd(cmd === "ls" ? ["list", ...rest] : rest);
    case "export": {
      const { values } = parseArgs({ args: rest, options: { ...common, secrets: { type: "boolean" }, output: { type: "string", short: "o" } } });
      const data = await client(values).exportData({ secrets: values.secrets });
      const json = JSON.stringify(data, null, 2) + "\n";
      if (values.output) { writeFileSync(values.output, json, { mode: values.secrets ? 0o600 : 0o644 }); err(`Wrote ${values.output}`); }
      else process.stdout.write(json);
      return 0;
    }
    case "import": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, "keep-slugs": { type: "boolean" } } });
      if (!positionals[0]) throw new UsageError("usage: cronlatch import <file.json> [--keep-slugs]");
      const r = await client(values).importData(JSON.parse(readFileSync(positionals[0], "utf8")), { keepSlugs: values["keep-slugs"] });
      out(`Imported ${r.monitors} monitors and ${r.channels} channels.${r.skipped.length ? `\nSkipped:\n  ${r.skipped.join("\n  ")}` : ""}`);
      return 0;
    }
    case "deploy": case "upgrade": {
      const { values } = parseArgs({ args: rest, options: {
        name: { type: "string", default: "cronlatch" }, "dry-run": { type: "boolean" }, url: { type: "string" }, "account-id": { type: "string" },
        var: { type: "string", multiple: true }, secret: { type: "string", multiple: true }, "email-binding": { type: "boolean" }, force: { type: "boolean" },
      } });
      const upgrade = cmd === "upgrade";
      const r = await deploy({
        name: values.name!, dryRun: !!values["dry-run"], publicUrl: values.url, accountId: values["account-id"],
        vars: kv(values.var, "--var"), secrets: kv(values.secret, "--secret"), emailBinding: !!values["email-binding"], force: !!values.force, upgrade, log: (s) => err(s),
      });
      if (values["dry-run"]) { out("\nDry run OK: the bundle and configuration are valid. Nothing was deployed."); return 0; }
      out("");
      out(upgrade ? `✓ cronlatch ${r.state.version} is live.` : "✓ cronlatch is deployed.");
      if (r.url) out(`  Dashboard:   ${r.url}`);
      if (r.generated) {
        out(`  Admin token: ${r.state.adminToken}`);
        out("");
        out(`  Sign in to the dashboard with the admin token. It, and the encryption key, are saved in`);
        out(`  ${configPath().replace(/config\.json$/, `instances/${r.state.name}.json`)} (readable only by you).`);
        out(`  Back that file up: without ENCRYPTION_KEY, saved channel and header secrets can't be read.`);
      }
      if (r.url) out(`\n  The CLI now points at this instance. Try: cronlatch monitors`);
      else out(`\n  Couldn't detect the URL from cf's output. Run \`cronlatch login --url <url> --token <admin token>\`.`);
      return 0;
    }
    default:
      throw new UsageError(`unknown command "${cmd}". Run \`cronlatch help\`.`);
  }
}

async function monitorsCmd(args: string[]): Promise<number> {
  const sub = args[0] && !args[0].startsWith("-") ? args[0] : "list";
  const rest = args[0] === sub ? args.slice(1) : args;
  if (sub === "list") {
    const { values } = parseArgs({ args: rest, options: { ...common, tag: { type: "string" }, kind: { type: "string" } } });
    const list = await client(values).monitors.list({ tag: values.tag, kind: values.kind as "job" | "heartbeat" | undefined });
    if (values.json) { out(JSON.stringify(list, null, 2)); return 0; }
    if (!list.length) { out("No monitors yet. Create one in the dashboard or with `cronlatch monitors create`."); return 0; }
    table([["ID", "STATUS", "KIND", "NAME", "SCHEDULE", "LAST SIGNAL"], ...list.map((m) => [m.id, m.status, m.kind, m.name, m.scheduleText, ago(m.lastPingAt)])]);
    return list.some((m) => m.status === "down") ? 2 : 0;
  }
  if (sub === "show") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: common });
    if (!positionals[0]) throw new UsageError("usage: cronlatch monitors show <id>");
    const m = await client(values as { url?: string; token?: string }).monitors.get(positionals[0]);
    if (values.json) { out(JSON.stringify(m, null, 2)); return 0; }
    printMonitor(m);
    return 0;
  }
  if (sub === "create") {
    const { values } = parseArgs({ args: rest, options: { ...common, name: { type: "string" }, every: { type: "string" }, cron: { type: "string" }, tz: { type: "string" },
      "job-url": { type: "string" }, method: { type: "string" }, body: { type: "string" }, grace: { type: "string" }, tag: { type: "string", multiple: true }, description: { type: "string" } } });
    if (!values.name) throw new UsageError("--name is required");
    if (!values.every === !values.cron) throw new UsageError("give exactly one of --every or --cron");
    const input: MonitorInput = {
      kind: values["job-url"] ? "job" : "heartbeat",
      name: values.name as string,
      schedule: values.every ? { kind: "period", periodSec: parseDuration(values.every as string) } : { kind: "cron", cron: values.cron as string, tz: (values.tz as string) ?? "UTC" },
    };
    if (values.description) input.description = values.description as string;
    if (values.tag) input.tags = values.tag as string[];
    if (values.grace) input.graceSec = parseDuration(values.grace as string);
    if (values["job-url"]) input.job = { url: values["job-url"] as string, method: ((values.method as string) ?? "POST").toUpperCase() as "POST", ...(values.body ? { body: values.body as string } : {}) };
    const m = await client(values as { url?: string; token?: string }).monitors.create(input);
    if (values.json) { out(JSON.stringify(m, null, 2)); return 0; }
    out(`Created ${m.kind} "${m.name}" (${m.id}), ${m.scheduleText}.`);
    if (m.pingUrl) out(`Ping URL: ${m.pingUrl}`);
    return 0;
  }
  if (["pause", "resume", "run", "delete"].includes(sub)) {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: common });
    const id = positionals[0];
    if (!id) throw new UsageError(`usage: cronlatch monitors ${sub} <id>`);
    const c = client(values as { url?: string; token?: string });
    if (sub === "run") {
      const r = await c.monitors.run(id);
      if (values.json) out(JSON.stringify(r, null, 2));
      else out(`${r.ok ? "✓ OK" : "✗ FAILED"}  ${r.statusCode !== null ? `HTTP ${r.statusCode}` : "no response"} in ${r.durationMs} ms${r.failures.length ? `\n  ${r.failures.join("\n  ")}` : ""}`);
      return r.ok ? 0 : 1;
    }
    if (sub === "delete") { await c.monitors.delete(id); out(`Deleted ${id}`); return 0; }
    const m = sub === "pause" ? await c.monitors.pause(id) : await c.monitors.resume(id);
    out(`${m.name}: ${m.status}`);
    return 0;
  }
  throw new UsageError(`unknown monitors command "${sub}"`);
}

function printMonitor(m: Monitor) {
  const rows: [string, string][] = [
    ["Name", m.name], ["ID", m.id], ["Kind", m.kind], ["Status", m.status + (m.suspendedReason ? ` (${m.suspendedReason})` : "")],
    ["Schedule", m.scheduleText], ["Grace", `${m.graceSec}s`], ["Last signal", ago(m.lastPingAt)], ["Next due", ago(m.nextDueAt)],
  ];
  if (m.pingUrl) rows.push(["Ping URL", m.pingUrl]);
  if (m.job) rows.push(["Request", `${m.job.method} ${m.job.url}`]);
  if (m.lastResult) rows.push(["Last result", m.lastResult]);
  if (m.tags.length) rows.push(["Tags", m.tags.join(", ")]);
  const w = Math.max(...rows.map((r) => r[0].length));
  for (const [k, v] of rows) out(`${k.padEnd(w)}  ${v}`);
}

async function doctor(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { url: { type: "string" }, token: { type: "string" } } });
  const t = resolveTarget(values);
  let failed = 0;
  const line = (ok: boolean | null, msg: string) => { out(`${ok === null ? "-" : ok ? "✓" : "✗"} ${msg}`); if (ok === false) failed++; };
  const [major] = process.versions.node.split(".").map(Number);
  line(major! >= 18, `Node.js ${process.versions.node}${major! >= 18 ? "" : " (needs 18 or newer)"}`);
  line(null, `CLI ${VERSION}, config ${configPath()}${loadConfig().url ? "" : " (not logged in)"}`);
  if (!t.url) { line(false, "No instance URL (cronlatch login, CRONLATCH_URL or --url)"); return 1; }
  const c = new Cronlatch({ url: t.url, token: t.token ?? "", timeoutMs: 10_000 });
  try {
    const h = await c.health();
    line(h.ok, `${c.url} is reachable (server ${h.version})`);
    if (h.version !== VERSION) line(null, `Server and CLI versions differ (${h.version} vs ${VERSION}). \`cronlatch upgrade\` updates a deployed instance.`);
  } catch (e) { line(false, `${c.url} is not reachable: ${(e as Error).message}`); return 1; }
  if (!t.token) { line(false, "No API token (cronlatch login, CRONLATCH_TOKEN or --token)"); return 1; }
  try {
    const m = await c.meta();
    line(m.authenticated, m.authenticated ? `Token accepted (scopes: ${m.scopes?.join(", ")})` : "Token rejected");
    if (m.authenticated) {
      const list = await c.monitors.list();
      const down = list.filter((x) => x.status === "down" || x.status === "late");
      line(down.length === 0, `${list.length} monitors${down.length ? `, ${down.length} down or late: ${down.map((x) => x.name).join(", ")}` : ", none down"}`);
    }
  } catch (e) { line(false, `API error: ${(e as Error).message}`); }
  return failed ? 1 : 0;
}

export async function cli(argv: string[]): Promise<number> {
  try {
    return await main(argv);
  } catch (e) {
    if (e instanceof UsageError) { err(`cronlatch: ${e.message}`); return 64; }
    if (e instanceof CronlatchError) { err(`cronlatch: ${e.message} (HTTP ${e.status}, ${e.code})`); return 1; }
    if (e && typeof e === "object" && "code" in e && String((e as { code: unknown }).code).startsWith("ERR_PARSE_ARGS")) { err(`cronlatch: ${(e as unknown as Error).message}`); return 64; }
    err(`cronlatch: ${(e as Error).message ?? e}`);
    return 1;
  }
}

export { randomToken };
