// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure conversion between the API monitor shape and the editable form state.
import { splitPeriod } from "./format";
import type { Assertion, Channel, Monitor } from "./types";

export type Unit = 60 | 3600 | 86400;
export interface MonitorForm {
  kind: "heartbeat" | "job";
  name: string; description: string; tags: string;
  scheduleKind: "period" | "cron";
  periodValue: number; periodUnit: Unit;
  cron: string; tz: string;
  graceValue: number; graceUnit: Unit;
  maxRuntimeValue: number | null; maxRuntimeUnit: Unit;
  url: string; method: string; headers: [string, string][]; secretHeaders: [string, string][];
  body: string; timeoutSec: number; retries: number; retryBackoffSec: number; assertions: Assertion[]; sign: boolean;
  failureThreshold: number; notifyRecovery: boolean; remindEveryMin: number;
  channelIds: string[];
}

export const METHODS_WITH_BODY = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function localTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

export function emptyForm(kind: "heartbeat" | "job", channels: Channel[], tz = localTimezone()): MonitorForm {
  return {
    kind, name: "", description: "", tags: "",
    scheduleKind: kind === "job" ? "cron" : "period", periodValue: 1, periodUnit: 86400, cron: "0 3 * * *", tz,
    graceValue: kind === "job" ? 0 : 1, graceUnit: 3600,
    maxRuntimeValue: null, maxRuntimeUnit: 3600,
    url: "", method: "POST", headers: [], secretHeaders: [], body: "", timeoutSec: 10, retries: 2, retryBackoffSec: 30, assertions: [], sign: true,
    failureThreshold: 1, notifyRecovery: true, remindEveryMin: 0,
    channelIds: channels.filter((c) => c.isDefault && c.enabled).map((c) => c.id),
  };
}

export function formFromMonitor(m: Monitor): MonitorForm {
  const grace = splitPeriod(m.graceSec || 0);
  const period = m.schedule.kind === "period" ? splitPeriod(m.schedule.periodSec) : { value: 1, unit: 86400 as Unit };
  const maxRt = m.heartbeat?.maxRuntimeSec ? splitPeriod(m.heartbeat.maxRuntimeSec) : null;
  return {
    kind: m.kind, name: m.name, description: m.description, tags: m.tags.join(", "),
    scheduleKind: m.schedule.kind,
    periodValue: period.value, periodUnit: period.unit,
    cron: m.schedule.kind === "cron" ? m.schedule.cron : "0 3 * * *", tz: m.schedule.kind === "cron" ? m.schedule.tz : localTimezone(),
    graceValue: m.graceSec ? grace.value : 0, graceUnit: m.graceSec ? grace.unit : 60,
    maxRuntimeValue: maxRt ? maxRt.value : null, maxRuntimeUnit: maxRt ? maxRt.unit : 3600,
    url: m.job?.url ?? "", method: m.job?.method ?? "POST",
    headers: Object.entries(m.job?.headers ?? {}), secretHeaders: Object.entries(m.job?.secretHeaders ?? {}),
    body: m.job?.body ?? "", timeoutSec: Math.round((m.job?.timeoutMs ?? 10000) / 1000), retries: m.job?.retries ?? 2,
    retryBackoffSec: m.job?.retryBackoffSec ?? 30, assertions: m.job?.assertions ?? [], sign: m.job?.sign ?? true,
    failureThreshold: m.alert.failureThreshold, notifyRecovery: m.alert.notifyRecovery, remindEveryMin: m.alert.remindEveryMin,
    channelIds: m.channelIds,
  };
}

const pairs = (p: [string, string][]) => Object.fromEntries(p.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v]));

/** Build the API payload. `create` includes `kind`; updates omit it. */
export function payloadFromForm(f: MonitorForm, create: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: f.name.trim(),
    description: f.description.trim(),
    tags: f.tags.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean),
    schedule: f.scheduleKind === "period" ? { kind: "period", periodSec: Math.round(f.periodValue * f.periodUnit) } : { kind: "cron", cron: f.cron.trim(), tz: f.tz },
    graceSec: Math.round(f.graceValue * f.graceUnit),
    alert: { failureThreshold: f.failureThreshold, notifyRecovery: f.notifyRecovery, remindEveryMin: f.remindEveryMin },
    channelIds: f.channelIds,
  };
  if (create) out.kind = f.kind;
  if (f.kind === "heartbeat") out.heartbeat = { maxRuntimeSec: f.maxRuntimeValue ? Math.round(f.maxRuntimeValue * f.maxRuntimeUnit) : null };
  else {
    const job: Record<string, unknown> = {
      url: f.url.trim(), method: f.method, headers: pairs(f.headers), secretHeaders: pairs(f.secretHeaders),
      timeoutMs: Math.round(f.timeoutSec * 1000), retries: f.retries, retryBackoffSec: f.retryBackoffSec, assertions: f.assertions, sign: f.sign,
    };
    if (METHODS_WITH_BODY.has(f.method) && f.body) job.body = f.body;
    out.job = job;
  }
  return out;
}

/** Client-side checks for fast feedback; the server validates everything again. */
export function validateForm(f: MonitorForm): Record<string, string> {
  const e: Record<string, string> = {};
  if (!f.name.trim()) e.name = "Give it a name.";
  if (f.scheduleKind === "period" && (!Number.isFinite(f.periodValue) || f.periodValue <= 0)) e["schedule.periodSec"] = "Enter how often it runs.";
  if (f.scheduleKind === "cron" && f.cron.trim().split(/\s+/).length !== 5 && !f.cron.trim().startsWith("@")) e["schedule.cron"] = "Use 5 fields: minute hour day month weekday.";
  if (f.kind === "job") {
    try { const u = new URL(f.url.trim()); if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(); }
    catch { e["job.url"] = "Enter a full http(s) URL."; }
  }
  return e;
}

export const CRON_PRESETS: [string, string][] = [
  ["*/5 * * * *", "Every 5 min"], ["0 * * * *", "Hourly"], ["0 3 * * *", "Daily 03:00"],
  ["0 9 * * 1-5", "Weekdays 09:00"], ["0 6 * * 1", "Mondays 06:00"], ["0 0 1 * *", "Monthly"],
];

export const COMMON_TIMEZONES = [
  "UTC", "America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York", "America/Sao_Paulo",
  "Europe/London", "Europe/Berlin", "Europe/Paris", "Europe/Moscow", "Africa/Lagos", "Africa/Johannesburg",
  "Asia/Dubai", "Asia/Kolkata", "Asia/Singapore", "Asia/Shanghai", "Asia/Tokyo", "Australia/Sydney", "Pacific/Auckland",
];

export function allTimezones(): string[] {
  try {
    const list = (Intl as unknown as { supportedValuesOf?(k: string): string[] }).supportedValuesOf?.("timeZone");
    if (list?.length) return ["UTC", ...list.filter((z) => z !== "UTC")];
  } catch { /* old browsers */ }
  return COMMON_TIMEZONES;
}
