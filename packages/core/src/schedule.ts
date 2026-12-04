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

export function describeSchedule(s: Schedule): string {
  if (s.kind === "cron") return `${s.cron} (${s.tz})`;
  const p = s.periodSec;
  if (p % 86400 === 0) return `every ${p / 86400} day${p === 86400 ? "" : "s"}`;
  if (p % 3600 === 0) return `every ${p / 3600} hour${p === 3600 ? "" : "s"}`;
  if (p % 60 === 0) return `every ${p / 60} minute${p === 60 ? "" : "s"}`;
  return `every ${p} seconds`;
}
