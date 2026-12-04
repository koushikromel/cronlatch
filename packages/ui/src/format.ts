// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Status } from "./types";

const UNITS: [number, string][] = [[86400, "d"], [3600, "h"], [60, "m"], [1, "s"]];

/** 90 → "1m 30s", 86400 → "1d". */
export function duration(sec: number): string {
  if (!Number.isFinite(sec)) return "—";
  if (sec < 1) return `${Math.round(sec * 1000)}ms`;
  const parts: string[] = [];
  let rest = Math.round(sec);
  for (const [n, u] of UNITS) {
    if (rest >= n) { parts.push(`${Math.floor(rest / n)}${u}`); rest %= n; }
    if (parts.length === 2) break;
  }
  return parts.join(" ") || "0s";
}

export function ms(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)} s`;
}

/** Relative time: "3m ago", "in 2h", "just now". */
export function ago(ts: number | null | undefined, now = Date.now()): string {
  if (ts === null || ts === undefined) return "never";
  const d = Math.round((now - ts) / 1000);
  if (Math.abs(d) < 5) return "just now";
  return d > 0 ? `${duration(d)} ago` : `in ${duration(-d)}`;
}

export function dateTime(ts: number | null | undefined): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** For <input type="datetime-local"> (local time). */
export function toLocalInput(ts: number): string {
  const d = new Date(ts - new Date(ts).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
}
export function fromLocalInput(v: string): number { return new Date(v).getTime(); }

export const STATUS_LABEL: Record<Status, string> = {
  new: "Waiting", up: "Up", down: "Down", paused: "Paused", late: "Late", running: "Running", suspended: "Suspended",
};
/** Sort order for lists: problems first. */
export const STATUS_RANK: Record<Status, number> = { down: 0, late: 1, suspended: 2, running: 3, new: 4, up: 5, paused: 6 };

export const EVENT_LABEL: Record<string, string> = {
  ping: "Ping", start: "Started", fail: "Failure ping", run: "Scheduled run", retry: "Retry", manual_run: "Manual run",
  down: "Went down", suppressed: "Alert suppressed",
};

/** Split seconds into the largest whole unit, for period inputs. */
export function splitPeriod(sec: number): { value: number; unit: 60 | 3600 | 86400 } {
  if (sec % 86400 === 0) return { value: sec / 86400, unit: 86400 };
  if (sec % 3600 === 0) return { value: sec / 3600, unit: 3600 };
  return { value: Math.round(sec / 60), unit: 60 };
}

export function plural(n: number, word: string): string { return `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`; }
