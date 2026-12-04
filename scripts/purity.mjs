#!/usr/bin/env node
// Fails if hosted-service code or words leak into the public repository.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FORBIDDEN = [/\bdodo/i, /\bstripe\b/i, /\bcheckout\b/i, /\bsubscriptions?\b/i, /\bbilling\b/i, /\bfounding\b/i, /cronlatch-cloud/i, /\bwhop\b/i];
const SKIP = [/^scripts\/purity\.mjs$/, /package-lock\.json$/, /(^|\/)LICENSE$/, /\.(png|jpg|ico|woff2?)$/];
const files = execSync("git ls-files --cached --others --exclude-standard", { encoding: "utf8" }).split("\n").filter(Boolean);
const hits = [];
for (const f of files) {
  if (SKIP.some((r) => r.test(f))) continue;
  let text;
  try { text = readFileSync(f, "utf8"); } catch { continue; }
  text.split("\n").forEach((line, i) => {
    for (const re of FORBIDDEN) if (re.test(line)) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 120)}`);
  });
}
if (hits.length) {
  console.error("purity check FAILED: hosted-service terms found in the public repo:\n" + hits.join("\n"));
  process.exit(1);
}
console.log(`purity check passed (${files.length} files scanned)`);
