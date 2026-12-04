#!/usr/bin/env node
// End-to-end smoke test against a real `wrangler dev` (workerd + Durable Object + alarms).
// Starts a local mock target, deploys nothing. Usage: node scripts/smoke-selfhost.mjs [--with-ui]
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { ADMIN_TOKEN as ADMIN, startInstance } from "./lib/dev-instance.mjs";

const withUi = process.argv.includes("--with-ui");
const PORT = 8790 + Math.floor(Math.random() * 100);
const MOCK = PORT + 200;
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`); };

// Mock target: records requests.
const received = [];
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    received.push({ url: req.url, method: req.method, headers: req.headers, body });
    if (req.url.startsWith("/fail")) { res.writeHead(500); res.end("nope"); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
}).listen(MOCK, "127.0.0.1");

const instance = await startInstance({ withUi, port: PORT }).catch((e) => { console.error(String(e)); process.exit(1); });
const stop = () => { instance.stop(); mock.close(); };
process.on("exit", stop);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (path, init = {}) => {
  const r = await fetch(`${BASE}/api/v1${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json", ...(init.headers ?? {}) }, body: init.json ? JSON.stringify(init.json) : init.body });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
};
const waitFor = async (fn, ms, step = 500) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(step); } return false; };

try {
  check("wrangler dev starts and /healthz answers", (await fetch(`${BASE}/healthz`)).ok);

  const ch = await api("/channels", { method: "POST", json: { kind: "webhook", name: "mock", config: { url: `http://127.0.0.1:${MOCK}/hook`, secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" } } });
  check("create webhook channel", ch.status === 201, ch.text.slice(0, 200));

  const hb = await api("/monitors", { method: "POST", json: { kind: "heartbeat", name: "smoke-hb", schedule: { kind: "period", periodSec: 60 }, graceSec: 5 } });
  check("create heartbeat", hb.status === 201);
  const pingUrl = hb.json.pingUrl.replace("localhost", "127.0.0.1");
  const ping = await fetch(pingUrl);
  check("ping URL works", ping.status === 200 && (await ping.text()) === "OK");
  const fail = await fetch(`${pingUrl}/fail`, { method: "POST", body: "boom" });
  check("fail ping accepted", fail.status === 200);
  const gotDown = await waitFor(() => received.some((r) => r.url === "/hook" && r.body.includes("monitor.down")), 20_000);
  check("DOWN alert delivered by the alarm to the webhook", gotDown);
  const hook = received.find((r) => r.url === "/hook");
  if (hook) {
    const secret = Buffer.from("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "base64");
    const expected = "v1," + createHmac("sha256", secret).update(`${hook.headers["webhook-id"]}.${hook.headers["webhook-timestamp"]}.${hook.body}`).digest("base64");
    check("webhook signature verifies (Standard Webhooks)", hook.headers["webhook-signature"] === expected);
  }

  // Clients against the real instance: the built CLI (`cronlatch run`) and the Python module.
  const { spawnSync } = await import("node:child_process");
  const { join } = await import("node:path");
  const root = join(import.meta.dirname, "..");
  const cliBin = join(root, "packages/cli/dist/bin.js");
  const cliHb = await api("/monitors", { method: "POST", json: { kind: "heartbeat", name: "smoke-cli", schedule: { kind: "period", periodSec: 3600 } } });
  const cliPing = cliHb.json.pingUrl.replace("localhost", "127.0.0.1");
  const cliRun = spawnSync(process.execPath, [cliBin, "run", "--url", cliPing, "--", "sh", "-c", "echo from-cli; exit 0"], { encoding: "utf8" });
  const cliEvents = await api(`/monitors/${cliHb.json.id}/events`);
  check("cronlatch run (CLI) reports start + success with output", cliRun.status === 0 && cliEvents.json.events.map((e) => e.type).join(",") === "ping,start" && (cliEvents.json.events[0].detail ?? "").includes("from-cli"), cliEvents.json.events.map((e) => e.type).join(","));
  const pyRun = spawnSync("python3", ["-m", "cronlatch", "run", "--url", cliPing, "--", "sh", "-c", "echo from-python; exit 5"], { encoding: "utf8", cwd: join(root, "clients/python") });
  const afterPy = await api(`/monitors/${cliHb.json.id}`);
  check("python -m cronlatch run reports a failing exit code", pyRun.status === 5 && afterPy.json.status === "down", `exit ${pyRun.status}, status ${afterPy.json.status}`);
  const ls = spawnSync(process.execPath, [cliBin, "monitors", "--json"], { encoding: "utf8", env: { ...process.env, CRONLATCH_URL: BASE, CRONLATCH_TOKEN: ADMIN } });
  check("cronlatch monitors (CLI) lists via the API", JSON.parse(ls.stdout || "[]").some((m) => m.name === "smoke-cli"));

  const job = await api("/monitors", { method: "POST", json: { kind: "job", name: "smoke-job", schedule: { kind: "cron", cron: "* * * * *", tz: "UTC" }, job: { url: `http://127.0.0.1:${MOCK}/job`, method: "POST", body: '{"x":1}', retries: 0, assertions: [{ type: "json_path", path: "ok", equals: true }] } } });
  check("create job (every minute)", job.status === 201, job.text.slice(0, 200));
  const run = await api(`/monitors/${job.json.id}/run`, { method: "POST" });
  check("run now executes the job", run.status === 200 && run.json.ok === true, run.text.slice(0, 200));
  const sched = await waitFor(() => received.filter((r) => r.url === "/job").length >= 2, 75_000, 1000);
  check("scheduled run fires from the Durable Object alarm", sched);
  const jr = received.filter((r) => r.url === "/job").at(-1);
  check("job request is signed and carries the run id", !!jr?.headers["webhook-signature"] && jr.headers["x-cronlatch-run-id"]?.startsWith(job.json.id));

  const { verifySignature } = await import("../packages/cli/dist/index.js");
  const secret = (await api("/settings/signing-secret/reveal", { method: "POST" })).json.secret;
  check("SDK verifySignature accepts the server-signed job request", await verifySignature({ secret, id: jr?.headers["webhook-id"], timestamp: jr?.headers["webhook-timestamp"], signature: jr?.headers["webhook-signature"], body: jr?.body ?? "" }));
  check("SDK verifySignature rejects a modified body", !(await verifySignature({ secret, id: jr?.headers["webhook-id"], timestamp: jr?.headers["webhook-timestamp"], signature: jr?.headers["webhook-signature"], body: (jr?.body ?? "") + " " })));

  const failing = await api("/monitors", { method: "POST", json: { kind: "job", name: "smoke-failing", schedule: { kind: "period", periodSec: 3600 }, job: { url: `http://127.0.0.1:${MOCK}/fail`, retries: 0 } } });
  const fr = await api(`/monitors/${failing.json.id}/run`, { method: "POST" });
  check("failing job reports HTTP 500", fr.json?.ok === false && fr.json.statusCode === 500);
  const st = await api(`/monitors/${failing.json.id}`);
  check("failing job is DOWN", st.json?.status === "down");

  if (withUi) {
    const html = await fetch(`${BASE}/`);
    check("dashboard HTML served from static assets", html.status === 200 && (await html.text()).includes("<div id=\"app\""));
    const deep = await fetch(`${BASE}/monitors/abc`);
    check("SPA fallback for deep links", deep.status === 200);
  }
} catch (err) {
  console.error(err);
  check("smoke run completed", false, String(err).slice(0, 300));
} finally {
  stop();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} smoke checks passed`);
  process.exit(failed ? 1 : 0);
}
