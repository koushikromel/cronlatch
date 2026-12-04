// SPDX-License-Identifier: AGPL-3.0-or-later
/** Pure state-machine functions. No I/O; every function takes `now` explicitly. */
import { nextAfter, type Schedule } from "../schedule";

export type StoredStatus = "new" | "up" | "down" | "paused";
export type DisplayStatus = StoredStatus | "late" | "running" | "suspended";

export interface MonitorState {
  kind: "heartbeat" | "job";
  status: StoredStatus;
  suspendedReason: string | null;
  schedule: Schedule;
  graceSec: number;
  lastPingAt: number | null;
  lastStartAt: number | null;
  nextDueAt: number | null;
  consecutiveFailures: number;
  maxRuntimeSec: number | null;
  failureThreshold: number;
  retryAt: number | null;
}

export type Transition = "down" | "up" | null;

export interface StepResult {
  patch: Partial<MonitorState> & { lastDurationMs?: number | null };
  transition: Transition;
  reason: string;
}

const iso = (t: number) => new Date(t).toISOString().replace(".000Z", "Z");

export function isActive(m: Pick<MonitorState, "status" | "suspendedReason">): boolean {
  return m.status !== "paused" && m.suspendedReason === null;
}

export function isRunning(m: Pick<MonitorState, "lastStartAt" | "lastPingAt">): boolean {
  return m.lastStartAt !== null && (m.lastPingAt === null || m.lastStartAt > m.lastPingAt);
}

/** When a heartbeat becomes DOWN if nothing else happens. */
export function heartbeatDeadline(m: MonitorState): number | null {
  if (m.kind !== "heartbeat" || !isActive(m) || m.status === "down") return null;
  const c: number[] = [];
  if (m.status === "up" && m.nextDueAt !== null) c.push(m.nextDueAt + m.graceSec * 1000);
  if (isRunning(m)) c.push(m.lastStartAt! + Math.max(m.graceSec, m.maxRuntimeSec ?? 0) * 1000);
  return c.length ? Math.min(...c) : null;
}

/** Next time the engine must wake up for this monitor. */
export function wakeTime(m: MonitorState): number | null {
  if (!isActive(m)) return null;
  if (m.kind === "heartbeat") return heartbeatDeadline(m);
  const c = [m.nextDueAt, m.retryAt].filter((x): x is number => x !== null);
  return c.length ? Math.min(...c) : null;
}

export function displayStatus(m: MonitorState, now: number): DisplayStatus {
  if (m.suspendedReason) return "suspended";
  if (m.status === "paused" || m.status === "down" || m.status === "new" && !isRunning(m)) return m.status;
  if (m.kind === "heartbeat") {
    if (isRunning(m)) return "running";
    if (m.status === "up" && m.nextDueAt !== null && now > m.nextDueAt) return "late";
  }
  return m.status;
}

export type Signal = { type: "success" } | { type: "start" } | { type: "fail"; exitCode?: number | null };

export function applySignal(m: MonitorState, sig: Signal, now: number): StepResult {
  const running = isRunning(m);
  const duration = running ? now - m.lastStartAt! : null;
  const revive: Partial<MonitorState> = m.status === "paused" ? { status: "new" } : {};
  const base = { ...m, ...revive };
  if (sig.type === "start") return { patch: { ...revive, lastStartAt: now }, transition: null, reason: "" };
  if (sig.type === "success") {
    return {
      patch: { ...revive, status: "up", lastPingAt: now, consecutiveFailures: 0, nextDueAt: nextAfter(m.schedule, now), lastDurationMs: duration },
      transition: base.status === "down" ? "up" : null,
      reason: duration !== null ? `Finished OK after ${Math.round(duration / 1000)} s.` : "Received a success ping.",
    };
  }
  const failures = base.consecutiveFailures + 1;
  const goesDown = failures >= m.failureThreshold && base.status !== "down";
  const code = sig.exitCode !== undefined && sig.exitCode !== null ? ` (exit code ${sig.exitCode})` : "";
  return {
    patch: {
      ...revive,
      lastPingAt: now,
      consecutiveFailures: failures,
      nextDueAt: nextAfter(m.schedule, now),
      lastDurationMs: duration,
      ...(goesDown ? { status: "down" as const } : {}),
    },
    transition: goesDown ? "down" : null,
    reason: `The job reported a failure${code}.${failures > 1 ? ` ${failures} failures in a row.` : ""}`,
  };
}

/** Called on wake: has an active heartbeat missed its deadline? */
export function checkDeadline(m: MonitorState, now: number): StepResult | null {
  const d = heartbeatDeadline(m);
  if (d === null || now < d) return null;
  const running = isRunning(m) && m.lastStartAt! + Math.max(m.graceSec, m.maxRuntimeSec ?? 0) * 1000 <= now;
  const reason = running
    ? `Started at ${iso(m.lastStartAt!)} but did not finish within ${Math.max(m.graceSec, m.maxRuntimeSec ?? 0)} s.`
    : `No ping received. Expected by ${iso(m.nextDueAt!)} (+${m.graceSec} s grace); last ping ${m.lastPingAt ? iso(m.lastPingAt) : "never"}.`;
  return { patch: { status: "down", consecutiveFailures: m.consecutiveFailures + 1 }, transition: "down", reason };
}

/** Outcome of one job attempt. `attempt` = retries already made for this scheduled run. */
export function jobOutcome(
  m: MonitorState,
  ok: boolean,
  now: number,
  attempt: number,
  retries: number,
  backoffSec: number,
  failureText: string,
): StepResult & { retry: boolean } {
  if (ok) {
    return {
      patch: { status: "up", consecutiveFailures: 0, retryAt: null, lastPingAt: now },
      transition: m.status === "down" ? "up" : null,
      reason: attempt > 0 ? `Succeeded on retry ${attempt}.` : "Run succeeded.",
      retry: false,
    };
  }
  if (attempt < retries) {
    return { patch: { retryAt: now + backoffSec * 1000 * 2 ** attempt, lastPingAt: now }, transition: null, reason: failureText, retry: true };
  }
  const failures = m.consecutiveFailures + 1;
  const goesDown = failures >= m.failureThreshold && m.status !== "down";
  return {
    patch: { retryAt: null, consecutiveFailures: failures, lastPingAt: now, ...(goesDown ? { status: "down" as const } : m.status === "new" ? {} : {}) },
    transition: goesDown ? "down" : null,
    reason: `${failureText}${attempt > 0 ? ` (after ${attempt} retr${attempt === 1 ? "y" : "ies"})` : ""}`,
    retry: false,
  };
}

export function dayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10).replace(/-/g, "");
}
export function monthKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 7);
}
