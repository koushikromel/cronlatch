// SPDX-License-Identifier: AGPL-3.0-or-later
import { Cron } from "croner";

export type Schedule =
  | { kind: "period"; periodSec: number }
  | { kind: "cron"; cron: string; tz: string };

const cache = new Map<string, Cron>();
function cronFor(expr: string, tz: string): Cron {
  const key = `${tz}|${expr}`;
  let c = cache.get(key);
  if (!c) {
    c = new Cron(expr, { timezone: tz, paused: true, mode: "5-part" });
    if (cache.size > 500) cache.clear();
    cache.set(key, c);
  }
  return c;
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const NICKNAMES = new Set(["@yearly", "@annually", "@monthly", "@weekly", "@daily", "@midnight", "@hourly"]);

/** Returns an error message, or null when the expression is a valid 5-field cron (or nickname). */
export function cronError(expr: string, tz = "UTC"): string | null {
  const e = expr.trim();
  if (e.length === 0 || e.length > 120) return "cron expression must be 1-120 characters";
  if (!NICKNAMES.has(e.toLowerCase()) && e.split(/\s+/).length !== 5)
    return "use 5 fields: minute hour day-of-month month day-of-week";
  if (!isValidTimezone(tz)) return `unknown timezone: ${tz}`;
  try {
    const c = cronFor(e, tz);
    if (!c.nextRun(new Date())) return "expression never fires";
    return null;
  } catch (err) {
    return `invalid cron expression: ${(err as Error).message}`;
  }
}

/** Next expected time strictly after `fromMs`. */
export function nextAfter(s: Schedule, fromMs: number): number {
  if (s.kind === "period") return fromMs + s.periodSec * 1000;
  const next = cronFor(s.cron.trim(), s.tz).nextRun(new Date(fromMs));
  if (!next) throw new Error("schedule never fires");
  return next.getTime();
}

export function nextRuns(s: Schedule, fromMs: number, n: number): number[] {
  const out: number[] = [];
  let t = fromMs;
  for (let i = 0; i < n; i++) {
    t = nextAfter(s, t);
    out.push(t);
  }
  return out;
}

/** Smallest gap between consecutive runs over the next `sample` runs (seconds). Used to enforce a minimum interval. */
export function minIntervalSec(s: Schedule, fromMs = Date.now(), sample = 48): number {
  if (s.kind === "period") return s.periodSec;
  const runs = nextRuns(s, fromMs, sample);
  let min = Infinity;
  for (let i = 1; i < runs.length; i++) min = Math.min(min, (runs[i]! - runs[i - 1]!) / 1000);
  return Number.isFinite(min) ? min : 0;
}

const DOW = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MON = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const NICK_TEXT: Record<string, string> = {
  "@yearly": "every year on 1 January at 00:00", "@annually": "every year on 1 January at 00:00", "@monthly": "on day 1 of every month at 00:00",
  "@weekly": "every Sunday at 00:00", "@daily": "every day at 00:00", "@midnight": "every day at 00:00", "@hourly": "every hour at :00",
};
const isNum = (f: string) => /^\d{1,2}$/.test(f);
const pad = (n: number) => String(n).padStart(2, "0");
function nameList(field: string, names: string[], offset = 0): string | null {
  const parts = field.split(",");
  const out: string[] = [];
  for (const p of parts) {
    const r = /^(\d{1,2})-(\d{1,2})$/.exec(p);
    if (r) { const a = names[Number(r[1]) % 7 === 0 && names.length === 7 ? 0 : Number(r[1]) - offset]; const b = names[names.length === 7 ? Number(r[2]) % 7 : Number(r[2]) - offset]; if (!a || !b) return null; out.push(`${a}–${b}`); continue; }
    if (!isNum(p)) return null;
    const n = names[names.length === 7 ? Number(p) % 7 : Number(p) - offset];
    if (!n) return null;
    out.push(n);
  }
  return out.join(", ");
}

/**
 * Plain-English text for common cron shapes ("every day at 02:30", "every 15 minutes",
 * "Monday–Friday at 09:00"). Returns null for shapes it does not recognise.
 */
export function explainCron(expr: string): string | null {
  const e = expr.trim().toLowerCase();
  if (NICK_TEXT[e]) return NICK_TEXT[e]!;
  const f = e.split(/\s+/);
  if (f.length !== 5) return null;
  const [mi, h, dom, mon, dow] = f as [string, string, string, string, string];
  let step: RegExpExecArray | null;
  if (h === "*" && dom === "*" && mon === "*" && dow === "*") {
    if (mi === "*") return "every minute";
    if ((step = /^\*\/(\d+)$/.exec(mi))) return `every ${step[1]} minutes`;
    if (isNum(mi)) return `every hour at :${pad(Number(mi))}`;
    return null;
  }
  if (!isNum(mi)) return null;
  let when: string;
  if ((step = /^\*\/(\d+)$/.exec(h))) when = `every ${step[1]} hours at :${pad(Number(mi))}`;
  else if (h.split(",").every(isNum)) when = `at ${h.split(",").map((x) => `${pad(Number(x))}:${pad(Number(mi))}`).join(", ")}`;
  else if (/^\d{1,2}-\d{1,2}$/.test(h)) { const [a, b] = h.split("-").map(Number) as [number, number]; when = `every hour from ${pad(a)}:${pad(Number(mi))} to ${pad(b)}:${pad(Number(mi))}`; }
  else return null;
  let days: string;
  if (dom === "*" && dow === "*") days = "every day";
  else if (dom === "*" && dow !== "*") { const d = nameList(dow, DOW); if (!d) return null; days = d === "Monday–Friday" ? "on weekdays" : `on ${d}`; }
  else if (dow === "*" && dom.split(",").every(isNum)) days = dom === "1" ? "on the 1st of the month" : `on day ${dom.split(",").join(", ")} of the month`;
  else return null;
  if (mon !== "*") { const m = nameList(mon, MON); if (!m) return null; days += ` in ${m}`; }
  return when.startsWith("every") ? `${when}, ${days}` : `${days} ${when}`;
}

export function describeSchedule(s: Schedule): string {
  if (s.kind === "cron") return `${explainCron(s.cron) ?? s.cron} (${s.tz})`;
  const p = s.periodSec;
  if (p % 86400 === 0) return `every ${p / 86400} day${p === 86400 ? "" : "s"}`;
  if (p % 3600 === 0) return `every ${p / 3600} hour${p === 3600 ? "" : "s"}`;
  if (p % 60 === 0) return `every ${p / 60} minute${p === 60 ? "" : "s"}`;
  return `every ${p} seconds`;
}
