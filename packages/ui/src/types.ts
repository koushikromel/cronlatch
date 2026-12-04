// SPDX-License-Identifier: AGPL-3.0-or-later
// Wire types of the cronlatch HTTP API (kept in sync with @cronlatch/core views).

export type Status = "new" | "up" | "down" | "paused" | "late" | "running" | "suspended";
export type Schedule = { kind: "period"; periodSec: number } | { kind: "cron"; cron: string; tz: string };
export type Assertion =
  | { type: "status"; in: number[] }
  | { type: "body_contains"; value: string }
  | { type: "body_not_contains"; value: string }
  | { type: "body_regex"; pattern: string }
  | { type: "json_path"; path: string; equals: string | number | boolean | null }
  | { type: "max_duration"; ms: number };

export interface JobSpec {
  url: string; method: string; headers: Record<string, string>; secretHeaders: Record<string, string>;
  body?: string; timeoutMs: number; retries: number; retryBackoffSec: number; assertions: Assertion[]; sign: boolean;
}
export interface AlertRules { failureThreshold: number; notifyRecovery: boolean; remindEveryMin: number }

export interface Monitor {
  id: string; kind: "heartbeat" | "job"; name: string; description: string; tags: string[];
  slug: string; badgeId: string; schedule: Schedule; scheduleText: string; graceSec: number;
  status: Status; suspendedReason: string | null;
  lastPingAt: number | null; lastStartAt: number | null; lastDurationMs: number | null; lastResult: string | null;
  nextDueAt: number | null; consecutiveFailures: number; openIncidentId: string | null; retryAt: number | null;
  job: JobSpec | null; heartbeat: { maxRuntimeSec: number | null } | null;
  alert: AlertRules; channelIds: string[];
  usage: { period: string | null; pings: number; runs: number };
  createdAt: number; updatedAt: number;
  pingUrl: string | null; badgeUrl: string;
}

export interface EventItem {
  monitorId: string; ts: number; seq: number; type: string;
  ok: boolean | null; statusCode: number | null; durationMs: number | null; exitCode: number | null; detail: string | null;
}
export interface Incident { id: string; monitorId: string; startedAt: number; endedAt: number | null; reason: string; monitorName?: string }
export type ChannelKind = "telegram" | "slack" | "discord" | "webhook" | "email";
export interface Channel { id: string; kind: ChannelKind; name: string; isDefault: boolean; enabled: boolean; createdAt: number; config: Record<string, unknown> }
export interface AlertItem {
  id: string; kind: string; state: "pending" | "sent" | "failed"; attempts: number; nextAt: number | null; lastError: string | null;
  createdAt: number; updatedAt: number; channel: { id: string; name: string; kind: string | null };
  monitor: { id: string; name: string; kind: string } | null; reason: string;
}
export interface Maintenance { id: string; monitorId: string | null; startsAt: number; endsAt: number; reason: string }
export interface Token { id: string; name: string; prefix: string; scopes: string[]; createdAt: number; lastUsedAt: number | null }
export interface Settings { instanceName: string; historyMode: "full" | "changes"; signingSecretSet: boolean; emailConfigured: boolean; emailProvider: string | null }
export interface Limits { maxMonitors: number; maxJobs: number; minIntervalSec: number; retentionDays: number; [k: string]: unknown }
export interface Usage { period: string; pings: number; runs: number; monitors: number; jobs: number; channels: number; limits: Limits }
export interface Summary { total: number; byStatus: Partial<Record<Status, number>>; openIncidents: number }

export interface NavLink { label: string; href: string }
export interface Meta {
  name: string; version: string; mode: string; authenticated: boolean;
  login?: "admin-token" | "external"; loginUrl?: string;
  scopes?: string[]; settings?: Settings | null; usage?: Usage | null;
  /** Where the source for the running version lives (AGPL-3.0 §13). */
  sourceUrl?: string;
  nav?: NavLink[]; banner?: { text: string; href?: string; tone?: "info" | "warn" | "danger" } | null; limitHelp?: NavLink | null;
}

export interface Problem { type: string; title: string; status: number; code: string; detail: string; issues?: { path: string; message: string }[] }
