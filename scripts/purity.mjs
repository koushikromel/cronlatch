#!/usr/bin/env node
// Fails if hosted-service code or words leak into the public repository.
// Usage: node scripts/purity.mjs            (working tree)
//        node scripts/purity.mjs --history  (every commit, every branch and tag)
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FORBIDDEN = [/\bdodo/i, /\bstripe\b/i, /\bcheckout\b/i, /\bsubscriptions?\b/i, /\bbilling\b/i, /\bfounding\b/i, /cronlatch-cloud/i, /\bwhop\b/i];
// Generic developer idioms that share a forbidden word.
const ALLOWED = [/actions\/checkout@v\d+/g, /\bgit checkout\b/g];
const SKIP = [/^scripts\/purity\.mjs$/, /package-lock\.json$/, /(^|\/)LICENSE$/, /\.(png|jpg|ico|woff2?)$/];

const clean = (line) => ALLOWED.reduce((l, re) => l.replace(re, ""), line);
const hits = [];

if (process.argv.includes("--history")) {
  const log = execSync("git log --all -p --no-color --format=commit:%h", { encoding: "utf8", maxBuffer: 1 << 30 });
  let commit = "", file = "";
  for (const line of log.split("\n")) {
    if (line.startsWith("commit:")) { commit = line.slice(7); continue; }
    if (line.startsWith("+++ b/")) { file = line.slice(6); continue; }
    if (!line.startsWith("+") || line.startsWith("+++") || SKIP.some((r) => r.test(file))) continue;
    for (const re of FORBIDDEN) if (re.test(clean(line))) hits.push(`${commit} ${file}: ${line.slice(1).trim().slice(0, 120)}`);
  }
  const msgs = execSync("git log --all --format=%h%x09%B", { encoding: "utf8" });
  for (const line of msgs.split("\n")) for (const re of FORBIDDEN) if (re.test(clean(line))) hits.push(`commit message: ${line.slice(0, 120)}`);
} else {
  const files = execSync("git ls-files --cached --others --exclude-standard", { encoding: "utf8" }).split("\n").filter(Boolean);
  for (const f of files) {
    if (SKIP.some((r) => r.test(f))) continue;
    let text;
    try { text = readFileSync(f, "utf8"); } catch { continue; }
    text.split("\n").forEach((line, i) => {
      for (const re of FORBIDDEN) if (re.test(clean(line))) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
}
if (hits.length) {
  console.error("purity check FAILED: hosted-service terms found in the public repo:\n" + hits.join("\n"));
  process.exit(1);
}
console.log(`purity check passed (${process.argv.includes("--history") ? "full git history" : "working tree"})`);
