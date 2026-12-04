#!/usr/bin/env node
// Looks for credentials in the working tree and in every commit. Known test fixtures are allowed.
import { execSync } from "node:child_process";

const PATTERNS = [
  ["cronlatch API token", /\bclt_[A-Za-z0-9]{40}\b/],
  ["webhook signing secret", /\bwhsec_[A-Za-z0-9+/=]{24,}/],
  ["private key", /-----BEGIN (RSA |EC |OPENSSH |)PRIVATE KEY-----/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["Slack webhook", /hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}/],
  ["Discord webhook", /discord(app)?\.com\/api\/webhooks\/\d{17,}\/[A-Za-z0-9_-]{50,}/],
  ["Telegram bot token", /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/],
  ["Resend key", /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}\b/],
  ["Cloudflare API token assignment", /CLOUDFLARE_API_TOKEN\s*[=:]\s*["']?[A-Za-z0-9_-]{40}/],
  ["secret assignment", /\b(ADMIN_TOKEN|ENCRYPTION_KEY|SESSION_SECRET)\s*[=:]\s*["']?(?!\$|<|\.\.\.|test-|smoke-|your-)[A-Za-z0-9_+/=-]{24,}/],
];
// Public test vectors and fixtures.
const ALLOW = [/whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw/, /clt_(wrong)+\b/];

const hits = [];
const scan = (where, line) => {
  if (ALLOW.some((r) => r.test(line))) return;
  for (const [name, re] of PATTERNS) if (re.test(line)) hits.push(`${where}: ${name}: ${line.trim().slice(0, 100)}`);
};
const files = execSync("git ls-files --cached --others --exclude-standard", { encoding: "utf8" }).split("\n").filter((f) => f && !/package-lock\.json$|\.(png|jpg)$/.test(f));
for (const f of files) {
  let text = "";
  try { text = execSync(`cat ${JSON.stringify(f)}`, { encoding: "utf8", maxBuffer: 1 << 28 }); } catch { continue; }
  text.split("\n").forEach((l, i) => scan(`${f}:${i + 1}`, l));
}
let commit = "", file = "";
for (const line of execSync("git log --all -p --no-color --format=commit:%h", { encoding: "utf8", maxBuffer: 1 << 30 }).split("\n")) {
  if (line.startsWith("commit:")) { commit = line.slice(7); continue; }
  if (line.startsWith("+++ b/")) { file = line.slice(6); continue; }
  if (line.startsWith("+") && !line.startsWith("+++") && !/package-lock\.json$/.test(file)) scan(`${commit} ${file}`, line.slice(1));
}
if (hits.length) { console.error(`secret scan FAILED:\n${[...new Set(hits)].join("\n")}`); process.exit(1); }
console.log(`secret scan passed (${files.length} files + full git history)`);
