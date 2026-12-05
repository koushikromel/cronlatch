#!/usr/bin/env node
// Browser end-to-end test of the dashboard against a real local instance (wrangler dev).
// Needs Chrome/Chromium: set CHROME_PATH or have /usr/bin/google-chrome. Build the UI first.
// Usage: node scripts/e2e-ui.mjs [--shots <dir>]
import { createServer } from "node:http";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { ADMIN_TOKEN, startInstance } from "./lib/dev-instance.mjs";

const shotsArg = process.argv.indexOf("--shots");
const SHOTS = shotsArg > 0 ? process.argv[shotsArg + 1] : null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const chrome = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
if (!chrome) { console.error("No Chrome found; set CHROME_PATH."); process.exit(2); }

const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`); };

const received = [];
const MOCK_PORT = 9300 + Math.floor(Math.random() * 200);
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    received.push({ url: req.url, headers: req.headers, body });
    if (req.url.startsWith("/fail")) { res.writeHead(500); res.end("upstream exploded"); return; }
    res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}');
  });
}).listen(MOCK_PORT, "127.0.0.1");

const inst = await startInstance({ withUi: true });
const browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: "light" });
const page = await ctx.newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error" && !/status of 40[134]/.test(m.text())) problems.push(`console: ${m.text()}`); });
const shot = async (name, p = page) => { if (SHOTS) await p.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };
const api = (path, init = {}) => fetch(`${inst.base}/api/v1${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" } }).then((r) => r.json());

try {
  // Short ADMIN_TOKEN used to leave the dashboard a blank white page: assets 200, API 500.
  const broken = await startInstance({ withUi: true, secrets: { ADMIN_TOKEN: "short" } });
  try {
    const htmlRes = await fetch(broken.base, { headers: { accept: "text/html" } });
    const html = await htmlRes.text();
    check("misconfigured root is a styled HTML error, not a blank page", htmlRes.status === 500 && /<h1>cronlatch is not configured<\/h1>/.test(html) && /ADMIN_TOKEN/.test(html) && /self-hosting docs/.test(html), String(htmlRes.status));
    await page.goto(`${broken.base}/monitors`);
    const visible = await page.getByRole("alert").waitFor({ timeout: 8_000 }).then(() => true, () => false);
    const text = visible ? await page.getByRole("alert").innerText() : await page.locator("body").innerText();
    check("misconfigured SPA route shows the secret error and docs link", visible && /ADMIN_TOKEN/.test(text) && /self-hosting docs/i.test(text) && text.trim().length > 0, text.slice(0, 160).replace(/\n/g, " "));
    await shot("00-misconfigured");
    problems.length = 0; // the 500s above are the case under test, not a dashboard bug
  } finally { broken.stop(); }

  const res = await page.goto(inst.base);
  const csp = res.headers()["content-security-policy"] ?? "";
  check("dashboard served with a strict CSP", csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'"), csp.slice(0, 80));
  await page.getByLabel("Admin token").waitFor();
  await shot("01-login");

  await page.getByLabel("Admin token").fill("wrong-token");
  await page.getByRole("button", { name: "Sign in" }).click();
  check("wrong token is rejected", await page.getByText("wrong admin token").waitFor({ timeout: 5000 }).then(() => true, () => false));
  await page.getByLabel("Admin token").fill(ADMIN_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByText("Create your first monitor").waitFor();
  check("sign-in leads to onboarding on an empty instance", true);
  await shot("02-onboarding");

  // Heartbeat via the UI
  await page.getByRole("link", { name: /Heartbeat/ }).click();
  await page.getByLabel("Name").fill("Nightly database backup");
  await page.getByLabel("Tags").fill("prod, db");
  await page.getByRole("button", { name: "Create monitor" }).first().click();
  await page.getByText("Ping URL").first().waitFor();
  const pingUrl = await page.getByLabel("Ping URL").inputValue();
  check("heartbeat created and ping URL shown", /\/ping\/[A-Za-z0-9]{22}$/.test(pingUrl), pingUrl);
  await fetch(pingUrl.replace("localhost", "127.0.0.1"));
  await page.reload();
  await page.locator(".pill-up").first().waitFor({ timeout: 10_000 });
  check("a ping turns the monitor Up in the dashboard", true);
  await shot("03-heartbeat-detail");

  // Channel via the UI
  await page.getByRole("navigation").getByRole("link", { name: "Alert channels" }).click();
  await page.getByRole("button", { name: "Add your first channel" }).click();
  await page.getByText("Webhook", { exact: true }).click();
  await page.getByLabel("Name").fill("Ops webhook");
  await page.getByRole("textbox", { name: "URL" }).fill(`http://127.0.0.1:${MOCK_PORT}/hook`);
  await page.getByRole("button", { name: "Generate" }).click();
  await shot("04-channel-editor");
  await page.getByRole("button", { name: "Add channel" }).last().click();
  await page.getByRole("button", { name: "Send test" }).waitFor();
  await page.getByRole("button", { name: "Send test" }).click();
  await page.getByText("Test alert sent to Ops webhook").waitFor({ timeout: 10_000 });
  check("webhook channel added and test alert delivered", received.some((r) => r.url === "/hook" && r.headers["webhook-signature"]?.startsWith("v1,")));
  await shot("05-channels");

  // Job via the UI with cron preview
  await page.getByRole("navigation").getByRole("link", { name: "Monitors" }).click();
  await page.getByRole("link", { name: "New monitor" }).click();
  await page.getByText("Scheduled job", { exact: true }).click();
  await page.getByLabel("Name").fill("Invoice sync");
  await page.getByRole("textbox", { name: "URL" }).fill(`http://127.0.0.1:${MOCK_PORT}/job`);
  await page.getByRole("button", { name: "Every 5 min" }).click();
  await page.getByText("every 5 minutes").waitFor({ timeout: 5000 });
  check("cron preview explains the schedule", true);
  await shot("06-job-form");
  await page.getByRole("button", { name: "Create monitor" }).first().click();
  await page.getByRole("button", { name: "Run now" }).click();
  await page.getByText("Run succeeded").waitFor({ timeout: 10_000 });
  const jobReq = received.find((r) => r.url === "/job");
  check("Run now calls the endpoint with a signed request", !!jobReq?.headers["webhook-signature"]);
  await page.reload();
  await page.getByText("Manual run").first().waitFor();
  await shot("07-job-detail");

  // A failing job, created through the API, shows first in the list
  const bad = await api("/monitors", { method: "POST", body: JSON.stringify({ kind: "job", name: "Report export", schedule: { kind: "cron", cron: "0 6 * * 1", tz: "Europe/Berlin" }, job: { url: `http://127.0.0.1:${MOCK_PORT}/fail`, retries: 0 } }) });
  await api(`/monitors/${bad.id}/run`, { method: "POST" });
  await page.getByRole("navigation").getByRole("link", { name: "Monitors" }).click();
  await page.locator("tbody tr").first().getByText("Report export").waitFor();
  check("down monitors sort to the top of the list", true);
  await shot("08-monitor-list");
  await page.getByRole("link", { name: "Report export" }).click();
  await page.getByText("upstream exploded").or(page.getByText("HTTP 500").first()).first().waitFor();
  await shot("09-failing-job");

  // Settings: signing secret + token
  await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Reveal secret" }).click();
  const secret = await page.getByLabel("Signing secret").inputValue();
  check("signing secret can be revealed", secret.startsWith("whsec_"));
  await page.getByRole("button", { name: "New token" }).click();
  await page.getByLabel("Name", { exact: true }).fill("CI");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const token = await page.getByLabel("API token").inputValue();
  check("API token created and shown once", token.startsWith("clt_"));
  const viaToken = await fetch(`${inst.base}/api/v1/monitors`, { headers: { authorization: `Bearer ${token}` } });
  check("the new token works against the API", viaToken.status === 200);
  await page.getByRole("button", { name: "Done" }).click();
  await shot("10-settings");

  // Maintenance
  await page.getByRole("navigation").getByRole("link", { name: "Maintenance" }).click();
  await page.getByRole("button", { name: "Now + 1 hour" }).click();
  await page.getByLabel("Reason").fill("DB migration");
  await page.getByRole("button", { name: "Schedule", exact: true }).click();
  await page.getByText("Active").first().waitFor();
  check("maintenance window scheduled", true);

  // Mobile + dark
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark", storageState: await ctx.storageState() });
  const mp = await mobile.newPage();
  await mp.goto(inst.base);
  await mp.locator("tbody tr").first().waitFor();
  await shot("11-mobile-dark-list", mp);
  await mobile.close();

  // Deep link + sign out
  await page.goto(`${inst.base}/monitors/${bad.id}`);
  await page.getByRole("heading", { name: /Report export/ }).waitFor();
  check("deep links load directly (SPA fallback)", true);
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByLabel("Admin token").waitFor();
  check("sign out returns to the login screen", true);

  check("no page errors or console errors", problems.length === 0, problems.join(" | ").slice(0, 400));
} catch (err) {
  console.error(err);
  await shot("zz-failure").catch(() => {});
  check("e2e run completed", false, String(err).split("\n")[0]);
} finally {
  await browser.close().catch(() => {});
  inst.stop(); mock.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} UI checks passed${SHOTS ? ` · screenshots in ${SHOTS}` : ""}`);
  process.exit(failed ? 1 : 0);
}
