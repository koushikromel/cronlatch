// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from "zod";
import { evaluate } from "../assertions";
import type { EmailSender } from "../email";
import { guardedFetch, type FetchFn } from "../fetcher";
import { checkUrl, type GuardOptions } from "../guard";
import { newBadgeId, newId, newSlug, newToken, sha256Hex } from "../ids";
import { DEFAULT_LIMITS, type Limits } from "../limits";
import { ChannelConfigSchemas, MASK, maskConfig, SECRET_FIELDS, type ChannelKind } from "../notify/channels";
import { deliver } from "../notify/deliver";
import type { AlertKind, AlertPayload } from "../notify/format";
import { describeSchedule, minIntervalSec, nextAfter, type Schedule } from "../schedule";
import {
  AlertRulesSchema, ChannelCreateSchema, ChannelUpdateSchema, MaintenanceCreateSchema, MonitorCreateSchema,
  MonitorUpdateSchema, SettingsUpdateSchema, TokenCreateSchema, type AlertRules, type JobSpec, type Scope,
} from "../schemas";
import type { SecretBox } from "../secretbox";
import { generateSigningSecret, signedHeaders } from "../signing";
import {
  applySignal, checkDeadline, dayKey, displayStatus, isActive, jobOutcome, monthKey, wakeTime,
  type DisplayStatus, type MonitorState, type Signal, type StepResult, type StoredStatus,
} from "./logic";
import { migrate } from "./migrations";

export type ErrorCode = "not_found" | "invalid" | "limit" | "conflict" | "forbidden" | "unavailable";
export class EngineError extends Error {
  constructor(public code: ErrorCode, message: string, public details?: unknown) {
    super(message);
    this.name = "EngineError";
  }
}

export interface AlarmStore {
  getAlarm(): Promise<number | null>;
  setAlarm(t: number): Promise<void>;
}

export interface EngineDeps {
  sql: SqlStorage;
  alarms: AlarmStore;
  secretBox: SecretBox;
  fetch: FetchFn;
  email: EmailSender | null;
  guard: GuardOptions;
  defaultLimits?: Limits;
  /** Base URL of the dashboard, used for links in alerts. */
  publicUrl?: string | null;
  /** Free plan: 50 subrequests per invocation. Keep headroom. */
  maxSubrequestsPerTick?: number;
  clock?: () => number;
}

type Row = Record<string, SqlStorageValue>;
interface MonitorRow {
  id: string; kind: "heartbeat" | "job"; name: string; description: string; tags: string; slug: string; badge_id: string;
  schedule: string; grace_s: number; status: StoredStatus; suspended_reason: string | null; last_ping_at: number | null;
  last_start_at: number | null; last_duration_ms: number | null; last_result: string | null; next_due_at: number | null;
  consecutive_failures: number; open_incident_id: string | null; retry_attempt: number; retry_at: number | null;
  run_scheduled_at: number | null; meter_period: string | null; meter_pings: number; meter_runs: number; config: string;
  secrets: string | null; channel_ids: string; created_at: number; updated_at: number;
}
interface StoredConfig {
  job?: Omit<JobSpec, "secretHeaders"> & { secretHeaderNames: string[] };
  heartbeat?: { maxRuntimeSec: number | null };
  alert: AlertRules;
}
interface StoredSecrets { headers: Record<string, string> }

export interface MonitorView {
  id: string; kind: "heartbeat" | "job"; name: string; description: string; tags: string[];
  slug: string; badgeId: string; schedule: Schedule; scheduleText: string; graceSec: number;
  status: DisplayStatus; suspendedReason: string | null;
  lastPingAt: number | null; lastStartAt: number | null; lastDurationMs: number | null; lastResult: string | null;
  nextDueAt: number | null; consecutiveFailures: number; openIncidentId: string | null; retryAt: number | null;
  job: (Omit<JobSpec, "secretHeaders"> & { secretHeaders: Record<string, string> }) | null;
  heartbeat: { maxRuntimeSec: number | null } | null;
  alert: AlertRules; channelIds: string[];
  usage: { period: string | null; pings: number; runs: number };
  createdAt: number; updatedAt: number;
}

export interface EventView {
  monitorId: string; ts: number; seq: number; type: string;
  ok: boolean | null; statusCode: number | null; durationMs: number | null; exitCode: number | null; detail: string | null;
}

export interface PingResult { status: "ok" | "not_found" | "rate_limited" | "suspended"; message: string }
export interface RunReport { ok: boolean; statusCode: number | null; durationMs: number; failures: string[]; attempt: number; retryAt: number | null; body: string }
export interface TickReport { now: number; deadlinesMissed: number; jobsRun: number; alertsSent: number; alertsFailed: number; deferred: boolean; nextWake: number | null }

const RETRY_BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000];
const MAX_ALERT_ATTEMPTS = RETRY_BACKOFF_MS.length + 1;
const DETAIL_MAX = 2048;
/** Ping bodies are usually command output, where the end matters most: keep the last part. */
const tailOf = (s: string, max: number) => (s.length <= max ? s : `…${s.slice(s.length - max + 1)}`);
const JOB_CONCURRENCY = 6;

const json = <T>(s: string | null | undefined, d: T): T => {
  if (!s) return d;
  try { return JSON.parse(s) as T; } catch { return d; }
};

function zodError(err: z.ZodError): EngineError {
  const issues = err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
  return new EngineError("invalid", issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; "), issues);
}
function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const r = schema.safeParse(input);
  if (!r.success) throw zodError(r.error);
  return r.data;
}

export class Engine {
  readonly sql: SqlStorage;
  clock: () => number;
  fetchFn: FetchFn;
  email: EmailSender | null;
  #deps: EngineDeps;
  #dayTables = new Set<string>();
  #buckets = new Map<string, { tokens: number; at: number }>();
  #usage: { period: string; pings: number; runs: number } | null = null;
  #limits: Limits | null = null;
  #lastPruneDay: string | null = null;

  constructor(deps: EngineDeps) {
    this.#deps = deps;
    this.sql = deps.sql;
    this.clock = deps.clock ?? Date.now;
    this.fetchFn = deps.fetch;
    this.email = deps.email;
    migrate(this.sql);
    for (const r of this.sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'ev\\_%' ESCAPE '\\'`)) this.#dayTables.add(r.name);
  }

  // ───────────────────────────── helpers ─────────────────────────────
  #rows<T = Row>(q: string, ...b: unknown[]): T[] {
    return this.sql.exec(q, ...(b as SqlStorageValue[])).toArray() as T[];
  }
  #one<T = Row>(q: string, ...b: unknown[]): T | null {
    return (this.#rows<T>(q, ...b)[0] ?? null);
  }
  #setting(key: string): string | null {
    return this.#one<{ value: string }>(`SELECT value FROM settings WHERE key=?`, key)?.value ?? null;
  }
  #putSetting(key: string, value: string) {
    this.sql.exec(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key, value);
  }

  getLimits(): Limits {
    if (!this.#limits) this.#limits = { ...(this.#deps.defaultLimits ?? DEFAULT_LIMITS), ...json<Partial<Limits>>(this.#setting("limits"), {}) };
    return this.#limits;
  }

  #state(r: MonitorRow): MonitorState {
    const cfg = json<StoredConfig>(r.config, { alert: AlertRulesSchema.parse({}) });
    return {
      kind: r.kind, status: r.status, suspendedReason: r.suspended_reason, schedule: JSON.parse(r.schedule) as Schedule,
      graceSec: r.grace_s, lastPingAt: r.last_ping_at, lastStartAt: r.last_start_at, nextDueAt: r.next_due_at,
      consecutiveFailures: r.consecutive_failures, maxRuntimeSec: cfg.heartbeat?.maxRuntimeSec ?? null,
      failureThreshold: cfg.alert.failureThreshold, retryAt: r.retry_at,
    };
  }

  #view(r: MonitorRow): MonitorView {
    const cfg = json<StoredConfig>(r.config, { alert: AlertRulesSchema.parse({}) });
    const st = this.#state(r);
    const period = monthKey(this.clock());
    let job: MonitorView["job"] = null;
    if (cfg.job) {
      const { secretHeaderNames, ...rest } = cfg.job;
      job = { ...rest, secretHeaders: Object.fromEntries(secretHeaderNames.map((n) => [n, MASK])) };
    }
    return {
      id: r.id, kind: r.kind, name: r.name, description: r.description, tags: json<string[]>(r.tags, []),
      slug: r.slug, badgeId: r.badge_id, schedule: st.schedule, scheduleText: describeSchedule(st.schedule), graceSec: r.grace_s,
      status: displayStatus(st, this.clock()), suspendedReason: r.suspended_reason,
      lastPingAt: r.last_ping_at, lastStartAt: r.last_start_at, lastDurationMs: r.last_duration_ms, lastResult: r.last_result,
      nextDueAt: r.next_due_at, consecutiveFailures: r.consecutive_failures, openIncidentId: r.open_incident_id, retryAt: r.retry_at,
      job, heartbeat: r.kind === "heartbeat" ? { maxRuntimeSec: cfg.heartbeat?.maxRuntimeSec ?? null } : null,
      alert: cfg.alert, channelIds: json<string[]>(r.channel_ids, []),
      usage: r.meter_period === period ? { period, pings: r.meter_pings, runs: r.meter_runs } : { period, pings: 0, runs: 0 },
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  #monitor(id: string): MonitorRow {
    const r = this.#one<MonitorRow>(`SELECT * FROM monitors WHERE id=?`, id);
    if (!r) throw new EngineError("not_found", "monitor not found");
    return r;
  }

  /** Persist state changes for one monitor in a single UPDATE (1 row written). */
  #writeState(id: string, p: StepResult["patch"] & Record<string, unknown>, extra: Record<string, SqlStorageValue> = {}) {
    const map: Record<string, string> = {
      status: "status", lastPingAt: "last_ping_at", lastStartAt: "last_start_at", nextDueAt: "next_due_at",
      consecutiveFailures: "consecutive_failures", retryAt: "retry_at", lastDurationMs: "last_duration_ms",
    };
    const sets: string[] = [];
    const vals: SqlStorageValue[] = [];
    for (const [k, v] of Object.entries(p)) {
      const col = map[k];
      if (col && v !== undefined) { sets.push(`${col}=?`); vals.push(v as SqlStorageValue); }
    }
    for (const [col, v] of Object.entries(extra)) { sets.push(`${col}=?`); vals.push(v); }
    if (!sets.length) return;
    sets.push("updated_at=?");
    vals.push(this.clock());
    this.sql.exec(`UPDATE monitors SET ${sets.join(", ")} WHERE id=?`, ...vals, id);
  }

  #meterCols(r: MonitorRow, kind: "pings" | "runs", now: number): Record<string, SqlStorageValue> {
    const period = monthKey(now);
    const same = r.meter_period === period;
    const usage = this.#usageNow(now);
    usage[kind]++;
    return {
      meter_period: period,
      meter_pings: (same ? r.meter_pings : 0) + (kind === "pings" ? 1 : 0),
      meter_runs: (same ? r.meter_runs : 0) + (kind === "runs" ? 1 : 0),
    };
  }

  #usageNow(now: number) {
    const period = monthKey(now);
    if (!this.#usage || this.#usage.period !== period) {
      const r = this.#one<{ p: number | null; r: number | null }>(`SELECT SUM(meter_pings) p, SUM(meter_runs) r FROM monitors WHERE meter_period=?`, period);
      this.#usage = { period, pings: r?.p ?? 0, runs: r?.r ?? 0 };
    }
    return this.#usage;
  }

  // ───────────────────────────── events (day tables) ─────────────────────────────
  #dayTable(ts: number): string {
    const name = `ev_${dayKey(ts)}`;
    if (!this.#dayTables.has(name)) {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS ${name}(
        monitor_id TEXT NOT NULL, ts INTEGER NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL,
        ok INTEGER, status_code INTEGER, duration_ms INTEGER, exit_code INTEGER, detail TEXT,
        PRIMARY KEY(monitor_id, ts, seq)) WITHOUT ROWID`);
      this.#dayTables.add(name);
    }
    return name;
  }

  logEvent(monitorId: string, ts: number, type: string, f: { ok?: boolean | null; statusCode?: number | null; durationMs?: number | null; exitCode?: number | null; detail?: string | null } = {}) {
    const t = this.#dayTable(ts);
    this.sql.exec(
      `INSERT INTO ${t}(monitor_id, ts, seq, type, ok, status_code, duration_ms, exit_code, detail)
       VALUES(?, ?, (SELECT COALESCE(MAX(seq), -1) + 1 FROM ${t} WHERE monitor_id=? AND ts=?), ?, ?, ?, ?, ?, ?)`,
      monitorId, ts, monitorId, ts, type,
      f.ok === undefined || f.ok === null ? null : f.ok ? 1 : 0,
      f.statusCode ?? null, f.durationMs ?? null, f.exitCode ?? null,
      f.detail ? f.detail.slice(0, DETAIL_MAX) : null,
    );
  }

  #eventView(r: Row): EventView {
    return {
      monitorId: r.monitor_id as string, ts: r.ts as number, seq: r.seq as number, type: r.type as string,
      ok: r.ok === null ? null : r.ok === 1, statusCode: r.status_code as number | null, durationMs: r.duration_ms as number | null,
      exitCode: r.exit_code as number | null, detail: r.detail as string | null,
    };
  }

  listEvents(monitorId: string, opts: { before?: number; limit?: number } = {}): { events: EventView[]; nextBefore: number | null } {
    this.#monitor(monitorId);
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const before = opts.before ?? Number.MAX_SAFE_INTEGER;
    const out: EventView[] = [];
    for (const t of [...this.#dayTables].sort().reverse()) {
      if (out.length >= limit) break;
      const rows = this.#rows(`SELECT * FROM ${t} WHERE monitor_id=? AND ts<? ORDER BY ts DESC, seq DESC LIMIT ?`, monitorId, before, limit - out.length);
      out.push(...rows.map((r) => this.#eventView(r)));
    }
    return { events: out, nextBefore: out.length === limit ? out[out.length - 1]!.ts : null };
  }

  listRecentEvents(limit = 50): EventView[] {
    const out: EventView[] = [];
    for (const t of [...this.#dayTables].sort().reverse().slice(0, 2)) {
      out.push(...this.#rows(`SELECT * FROM ${t} ORDER BY ts DESC LIMIT ?`, limit).map((r) => this.#eventView(r)));
    }
    return out.sort((a, b) => b.ts - a.ts).slice(0, Math.min(limit, 200));
  }

  // ───────────────────────────── alerts ─────────────────────────────
  #inMaintenance(monitorId: string, now: number): boolean {
    return !!this.#one(`SELECT 1 FROM maintenance WHERE (monitor_id IS NULL OR monitor_id=?) AND starts_at<=? AND ends_at>? LIMIT 1`, monitorId, now, now);
  }

  #enqueue(r: MonitorRow, kind: AlertKind, reason: string, incidentId: string | null, now: number): number {
    if (kind !== "test" && this.#inMaintenance(r.id, now)) {
      this.logEvent(r.id, now, "suppressed", { detail: `${kind} alert suppressed by maintenance window` });
      return 0;
    }
    const ids = json<string[]>(r.channel_ids, []);
    if (!ids.length) return 0;
    const channels = this.#rows<{ id: string }>(`SELECT id FROM channels WHERE enabled=1 AND id IN (${ids.map(() => "?").join(",")})`, ...ids);
    const payload: AlertPayload = {
      kind, monitor: { id: r.id, name: r.name, kind: r.kind }, reason, at: now, incidentId,
      url: this.#deps.publicUrl ? `${this.#deps.publicUrl.replace(/\/$/, "")}/monitors/${r.id}` : null,
    };
    for (const c of channels) {
      this.sql.exec(`INSERT INTO outbox(id, channel_id, monitor_id, incident_id, kind, payload, attempts, next_at, state, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, 0, ?, 'pending', ?, ?)`, newId("alr"), c.id, r.id, incidentId, kind, JSON.stringify(payload), now, now, now);
    }
    return channels.length;
  }

  /** Apply a state transition: incidents + alerts. Returns extra columns for the monitor UPDATE. */
  #transition(r: MonitorRow, t: "down" | "up", reason: string, now: number): Record<string, SqlStorageValue> {
    const cfg = json<StoredConfig>(r.config, { alert: AlertRulesSchema.parse({}) });
    if (t === "down") {
      const id = newId("inc");
      const remind = cfg.alert.remindEveryMin > 0 ? now + cfg.alert.remindEveryMin * 60_000 : null;
      this.sql.exec(`INSERT INTO incidents(id, monitor_id, started_at, reason, next_reminder_at) VALUES(?,?,?,?,?)`, id, r.id, now, reason, remind);
      this.#enqueue(r, "down", reason, id, now);
      return { open_incident_id: id };
    }
    if (r.open_incident_id) this.sql.exec(`UPDATE incidents SET ended_at=?, next_reminder_at=NULL WHERE id=?`, now, r.open_incident_id);
    if (cfg.alert.notifyRecovery) this.#enqueue(r, "up", reason, r.open_incident_id, now);
    return { open_incident_id: null };
  }

  async #ensureWake(t: number | null) {
    if (t === null) return;
    const now = this.clock();
    const cur = await this.#deps.alarms.getAlarm();
    if (cur === null || t < cur) await this.#deps.alarms.setAlarm(Math.max(t, now));
  }

  #historyMode(): "full" | "changes" {
    return (this.#setting("history_mode") as "full" | "changes" | null) ?? "full";
  }

  // ───────────────────────────── ping (hot path) ─────────────────────────────
  #rateOk(key: string, perMinute: number, now: number): boolean {
    const b = this.#buckets.get(key) ?? { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute);
    b.at = now;
    if (this.#buckets.size > 5000) this.#buckets.clear();
    this.#buckets.set(key, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  async ping(slug: string, signal: Signal, opts: { body?: string | null } = {}): Promise<PingResult> {
    const r = this.#one<MonitorRow>(`SELECT * FROM monitors WHERE slug=?`, slug);
    if (!r || r.kind !== "heartbeat") return { status: "not_found", message: "not found" };
    if (r.suspended_reason) return { status: "suspended", message: `monitor suspended (${r.suspended_reason})` };
    const now = this.clock();
    const limits = this.getLimits();
    if (!this.#rateOk(r.id, limits.pingsPerMinutePerMonitor, now)) return { status: "rate_limited", message: "too many pings for this monitor" };
    const overBudget = limits.monthlyPings !== null && this.#usageNow(now).pings >= limits.monthlyPings;
    const st = this.#state(r);
    const step = applySignal(st, signal, now);
    const extra: Record<string, SqlStorageValue> = { ...this.#meterCols(r, "pings", now) };
    if (step.transition) Object.assign(extra, this.#transition(r, step.transition, step.reason, now));
    if (signal.type !== "start") extra.last_result = signal.type === "success" ? "OK" : step.reason;
    this.#writeState(r.id, step.patch, extra);
    const log = !overBudget && (this.#historyMode() === "full" || step.transition !== null || signal.type === "fail");
    if (log) {
      this.logEvent(r.id, now, signal.type === "success" ? "ping" : signal.type, {
        ok: signal.type === "start" ? null : signal.type === "success",
        exitCode: signal.type === "fail" ? signal.exitCode ?? null : signal.type === "success" ? 0 : null,
        durationMs: step.patch.lastDurationMs ?? null,
        detail: opts.body ? tailOf(opts.body, DETAIL_MAX) : step.transition ? step.reason : null,
      });
    }
    if (step.transition) await this.#ensureWake(now);
    else await this.#ensureWake(wakeTime({ ...st, ...step.patch } as MonitorState));
    return { status: "ok", message: "OK" };
  }

  // ───────────────────────────── jobs ─────────────────────────────
  async #signingSecret(): Promise<string> {
    const sealed = this.#setting("signing_secret");
    if (sealed) return this.#deps.secretBox.open(sealed, "settings:signing_secret");
    const s = generateSigningSecret();
    this.#putSetting("signing_secret", await this.#deps.secretBox.seal(s, "settings:signing_secret"));
    return s;
  }

  async #executeJob(r: MonitorRow, scheduledAt: number, attempt: number, manual: boolean) {
    const cfg = json<StoredConfig>(r.config, { alert: AlertRulesSchema.parse({}) });
    const spec = cfg.job!;
    const secrets = r.secrets ? await this.#deps.secretBox.openJson<StoredSecrets>(r.secrets, `monitor:${r.id}`) : { headers: {} };
    const now = this.clock();
    const runId = manual ? `${r.id}.manual.${now}` : `${r.id}.${Math.floor(scheduledAt / 1000)}`;
    const body = spec.method === "GET" || spec.method === "HEAD" ? "" : spec.body ?? "";
    const headers: Record<string, string> = {
      ...spec.headers, ...secrets.headers,
      "x-cronlatch-monitor": r.id, "x-cronlatch-run-id": runId, "x-cronlatch-attempt": String(attempt + 1),
      "x-cronlatch-scheduled-at": new Date(scheduledAt).toISOString(),
    };
    if (spec.sign) Object.assign(headers, await signedHeaders(await this.#signingSecret(), body, { id: runId, nowMs: now }));
    const result = await guardedFetch(
      { url: spec.url, method: spec.method, headers, body: body || undefined, timeoutMs: spec.timeoutMs },
      { fetch: this.fetchFn, guard: this.#deps.guard, now: this.clock },
    );
    const verdict = evaluate(result, spec.assertions);
    return { result, verdict, runId };
  }

  /** Run one job attempt and persist the outcome (1 UPDATE + 1 event). */
  async #runJob(r: MonitorRow, mode: "scheduled" | "retry" | "manual"): Promise<RunReport> {
    const cfg = json<StoredConfig>(r.config, { alert: AlertRulesSchema.parse({}) });
    const spec = cfg.job!;
    const now0 = this.clock();
    const scheduledAt = mode === "retry" ? r.run_scheduled_at ?? now0 : mode === "scheduled" ? r.next_due_at ?? now0 : now0;
    const attempt = mode === "retry" ? r.retry_attempt : 0;
    const { result, verdict } = await this.#executeJob(r, scheduledAt, attempt, mode === "manual");
    const now = this.clock();
    // Re-read: the row may have changed while the request was in flight.
    const fresh = this.#one<MonitorRow>(`SELECT * FROM monitors WHERE id=?`, r.id);
    const report: RunReport = { ok: verdict.ok, statusCode: result.status, durationMs: result.durationMs, failures: verdict.failures, attempt, retryAt: null, body: result.body.slice(0, DETAIL_MAX) };
    if (!fresh) return report;
    const st = this.#state(fresh);
    const failureText = verdict.failures.join("; ");
    const out = jobOutcome(st, verdict.ok, now, attempt, mode === "manual" ? 0 : spec.retries, spec.retryBackoffSec, failureText);
    const extra: Record<string, SqlStorageValue> = { ...this.#meterCols(fresh, "runs", now), last_duration_ms: result.durationMs };
    extra.last_result = verdict.ok ? `HTTP ${result.status} in ${result.durationMs} ms` : failureText.slice(0, 500);
    if (mode !== "manual") {
      extra.retry_attempt = out.retry ? attempt + 1 : 0;
      extra.run_scheduled_at = out.retry ? scheduledAt : null;
    }
    if (mode === "scheduled" && isActive(st)) out.patch.nextDueAt = nextAfter(st.schedule, Math.max(now, scheduledAt));
    if (out.transition) Object.assign(extra, this.#transition(fresh, out.transition, out.reason, now));
    this.#writeState(fresh.id, out.patch, extra);
    report.retryAt = out.retry ? out.patch.retryAt ?? null : null;
    if (this.#historyMode() === "full" || !verdict.ok || out.transition) {
      const detail = verdict.ok ? result.body.slice(0, 500) : `${failureText}${result.body ? `\n\n${result.body.slice(0, 1000)}` : ""}`;
      this.logEvent(fresh.id, now, out.retry ? "retry" : mode === "manual" ? "manual_run" : "run", {
        ok: verdict.ok, statusCode: result.status, durationMs: result.durationMs, detail,
      });
    }
    return report;
  }

  async runNow(id: string): Promise<RunReport> {
    const r = this.#monitor(id);
    if (r.kind !== "job") throw new EngineError("invalid", "only job monitors can be run");
    const rep = await this.#runJob(r, "manual");
    await this.#ensureWake(this.#nextWake());
    return rep;
  }

  // ───────────────────────────── alarm tick ─────────────────────────────
  /**
   * When the engine next needs to run (null = nothing scheduled). Hosts can compare it with the
   * armed alarm to detect a lost or stuck alarm and call tick() to recover.
   */
  nextWakeAt(): number | null {
    return this.#nextWake();
  }

  #nextWake(): number | null {
    let next: number | null = null;
    const take = (t: number | null | undefined) => { if (t !== null && t !== undefined && (next === null || t < next)) next = t; };
    for (const r of this.#rows<MonitorRow>(`SELECT * FROM monitors WHERE status!='paused' AND suspended_reason IS NULL`)) take(wakeTime(this.#state(r)));
    take(this.#one<{ t: number | null }>(`SELECT MIN(next_at) t FROM outbox WHERE state='pending'`)?.t);
    take(this.#one<{ t: number | null }>(`SELECT MIN(next_reminder_at) t FROM incidents WHERE ended_at IS NULL`)?.t);
    return next;
  }

  async tick(): Promise<TickReport> {
    const now = this.clock();
    let budget = this.#deps.maxSubrequestsPerTick ?? 40;
    const report: TickReport = { now, deadlinesMissed: 0, jobsRun: 0, alertsSent: 0, alertsFailed: 0, deferred: false, nextWake: null };
    const rows = this.#rows<MonitorRow>(`SELECT * FROM monitors WHERE status!='paused' AND suspended_reason IS NULL`);

    // 1. Heartbeat deadlines.
    for (const r of rows) {
      if (r.kind !== "heartbeat") continue;
      const step = checkDeadline(this.#state(r), now);
      if (!step) continue;
      const extra = { ...this.#transition(r, "down", step.reason, now), last_result: step.reason };
      this.#writeState(r.id, step.patch, extra);
      this.logEvent(r.id, now, "down", { ok: false, detail: step.reason });
      report.deadlinesMissed++;
    }

    // 2. Due jobs (scheduled runs and retries), bounded by the subrequest budget.
    const limits = this.getLimits();
    const due = rows
      .filter((r) => r.kind === "job" && ((r.retry_at !== null && r.retry_at <= now) || (r.retry_at === null && r.next_due_at !== null && r.next_due_at <= now)))
      .sort((a, b) => (a.retry_at ?? a.next_due_at!) - (b.retry_at ?? b.next_due_at!));
    const runnable: { r: MonitorRow; mode: "scheduled" | "retry" }[] = [];
    for (const r of due) {
      if (budget < 4) { report.deferred = true; break; }
      if (r.retry_at === null && limits.monthlyRuns !== null && this.#usageNow(now).runs >= limits.monthlyRuns) {
        // Over the monthly run budget: skip this run, keep the schedule moving.
        this.#writeState(r.id, { nextDueAt: nextAfter(this.#state(r).schedule, now) }, { last_result: "Skipped: monthly run budget reached" });
        continue;
      }
      budget -= 4; // 1 request + up to 3 redirects
      runnable.push({ r, mode: r.retry_at !== null ? "retry" : "scheduled" });
    }
    for (let i = 0; i < runnable.length; i += JOB_CONCURRENCY) {
      const batch = runnable.slice(i, i + JOB_CONCURRENCY);
      await Promise.all(batch.map(async ({ r, mode }) => {
        try { await this.#runJob(r, mode); } catch (err) {
          // Never let one job break the tick; record the failure and move on.
          this.#writeState(r.id, mode === "scheduled" ? { nextDueAt: nextAfter(this.#state(r).schedule, this.clock()) } : { retryAt: null }, { last_result: `internal error: ${(err as Error).message}`.slice(0, 500) });
        }
      }));
      report.jobsRun += batch.length;
    }

    // 3. Reminders for open incidents.
    for (const inc of this.#rows<{ id: string; monitor_id: string; reason: string }>(`SELECT id, monitor_id, reason FROM incidents WHERE ended_at IS NULL AND next_reminder_at<=?`, now)) {
      const r = this.#one<MonitorRow>(`SELECT * FROM monitors WHERE id=?`, inc.monitor_id);
      if (!r || r.status !== "down") { this.sql.exec(`UPDATE incidents SET next_reminder_at=NULL WHERE id=?`, inc.id); continue; }
      const cfg = json<StoredConfig>(r.config, { alert: AlertRulesSchema.parse({}) });
      this.#enqueue(r, "reminder", inc.reason, inc.id, now);
      this.sql.exec(`UPDATE incidents SET next_reminder_at=? WHERE id=?`, cfg.alert.remindEveryMin > 0 ? now + cfg.alert.remindEveryMin * 60_000 : null, inc.id);
    }

    // 4. Alert outbox.
    const pending = this.#rows<{ id: string }>(`SELECT id FROM outbox WHERE state='pending' AND next_at<=? ORDER BY next_at LIMIT 50`, this.clock());
    for (const p of pending) {
      if (budget < 1) { report.deferred = true; break; }
      const res = await this.#deliverOne(p.id);
      budget -= Math.max(res.subrequests, 1);
      if (res.ok) report.alertsSent++; else report.alertsFailed++;
    }

    // 5. Daily retention pruning (DROP TABLE costs no billed row writes).
    this.#pruneIfDue(now);

    // 6. Next wake.
    const next = report.deferred ? now + 1000 : this.#nextWake();
    if (next !== null) await this.#deps.alarms.setAlarm(Math.max(next, this.clock() + 1000));
    report.nextWake = next;
    return report;
  }

  async #deliverOne(outboxId: string): Promise<{ ok: boolean; error: string | null; subrequests: number }> {
    const o = this.#one<{ id: string; channel_id: string; payload: string; attempts: number }>(`SELECT * FROM outbox WHERE id=?`, outboxId);
    if (!o) return { ok: false, error: "gone", subrequests: 0 };
    const now = this.clock();
    const ch = this.#one<{ id: string; kind: ChannelKind; config: string; enabled: number }>(`SELECT * FROM channels WHERE id=?`, o.channel_id);
    if (!ch || !ch.enabled) {
      this.sql.exec(`UPDATE outbox SET state='failed', last_error=?, updated_at=? WHERE id=?`, "channel deleted or disabled", now, o.id);
      return { ok: false, error: "channel deleted or disabled", subrequests: 0 };
    }
    if (!this.getLimits().channelKinds.includes(ch.kind)) {
      // A host lowered this tenant's limits: keep the channel, but don't deliver through it.
      const error = `${ch.kind} alerts are not available on this account`;
      this.sql.exec(`UPDATE outbox SET state='failed', attempts=attempts+1, next_at=NULL, last_error=?, updated_at=? WHERE id=?`, error, now, o.id);
      return { ok: false, error, subrequests: 0 };
    }
    let res: { ok: boolean; error: string | null; subrequests: number };
    try {
      const config = await this.#deps.secretBox.openJson<Record<string, unknown>>(ch.config, `channel:${ch.id}`);
      res = await deliver(ch.kind, config, JSON.parse(o.payload) as AlertPayload, { fetch: this.fetchFn, guard: this.#deps.guard, email: this.email, now: this.clock });
    } catch (err) {
      res = { ok: false, error: (err as Error).message, subrequests: 0 };
    }
    const attempts = o.attempts + 1;
    if (res.ok) this.sql.exec(`UPDATE outbox SET state='sent', attempts=?, next_at=NULL, last_error=NULL, updated_at=? WHERE id=?`, attempts, this.clock(), o.id);
    else if (attempts >= MAX_ALERT_ATTEMPTS) this.sql.exec(`UPDATE outbox SET state='failed', attempts=?, next_at=NULL, last_error=?, updated_at=? WHERE id=?`, attempts, res.error, this.clock(), o.id);
    else this.sql.exec(`UPDATE outbox SET attempts=?, next_at=?, last_error=?, updated_at=? WHERE id=?`, attempts, now + RETRY_BACKOFF_MS[attempts - 1]!, res.error, this.clock(), o.id);
    return res;
  }

  #pruneIfDue(now: number) {
    const today = dayKey(now);
    if (this.#lastPruneDay === today) return;
    if (this.#setting("last_prune_day") === today) { this.#lastPruneDay = today; return; }
    const cutoff = now - this.getLimits().retentionDays * 86_400_000;
    const cutoffKey = `ev_${dayKey(cutoff)}`;
    for (const t of [...this.#dayTables]) if (t < cutoffKey) { this.sql.exec(`DROP TABLE IF EXISTS ${t}`); this.#dayTables.delete(t); }
    this.sql.exec(`DELETE FROM incidents WHERE ended_at IS NOT NULL AND ended_at<?`, cutoff);
    this.sql.exec(`DELETE FROM outbox WHERE state!='pending' AND updated_at<?`, cutoff);
    this.sql.exec(`DELETE FROM maintenance WHERE ends_at<?`, cutoff);
    this.#putSetting("last_prune_day", today);
    this.#lastPruneDay = today;
  }

  // ───────────────────────────── monitors CRUD ─────────────────────────────
  #checkLimitsFor(kind: "heartbeat" | "job", schedule: Schedule, excludeId: string | null) {
    const limits = this.getLimits();
    const counts = this.#one<{ total: number; jobs: number }>(`SELECT COUNT(*) total, COALESCE(SUM(kind='job'),0) jobs FROM monitors WHERE id IS NOT ?`, excludeId)!;
    if (excludeId === null && counts.total >= limits.maxMonitors) throw new EngineError("limit", `monitor limit reached (${limits.maxMonitors})`, { limit: "maxMonitors", value: limits.maxMonitors });
    if (excludeId === null && kind === "job" && counts.jobs >= limits.maxJobs) throw new EngineError("limit", `job limit reached (${limits.maxJobs})`, { limit: "maxJobs", value: limits.maxJobs });
    const interval = minIntervalSec(schedule, this.clock());
    if (interval < limits.minIntervalSec) throw new EngineError("limit", `schedule runs every ${Math.round(interval)} s; the minimum interval is ${limits.minIntervalSec} s`, { limit: "minIntervalSec", value: limits.minIntervalSec });
  }

  #checkTarget(url: string) {
    const g = checkUrl(url, this.#deps.guard);
    if (!g.ok) throw new EngineError("invalid", `job.url: ${g.reason}`);
  }

  #validChannelIds(ids: string[]): string[] {
    const uniq = [...new Set(ids)];
    if (!uniq.length) return [];
    const found = this.#rows<{ id: string }>(`SELECT id FROM channels WHERE id IN (${uniq.map(() => "?").join(",")})`, ...uniq).map((r) => r.id);
    const missing = uniq.filter((i) => !found.includes(i));
    if (missing.length) throw new EngineError("invalid", `unknown channel(s): ${missing.join(", ")}`);
    return uniq;
  }

  async #splitJob(job: JobSpec, monitorId: string, previous: StoredSecrets | null): Promise<{ stored: StoredConfig["job"]; secrets: string | null }> {
    const { secretHeaders, ...rest } = job;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(secretHeaders)) {
      if (v === MASK || v.startsWith(MASK)) {
        const prev = previous?.headers[k];
        if (prev === undefined) throw new EngineError("invalid", `job.secretHeaders.${k}: no stored value to keep; send the real value`);
        headers[k] = prev;
      } else headers[k] = v;
    }
    const names = Object.keys(headers);
    return {
      stored: { ...rest, secretHeaderNames: names },
      secrets: names.length ? await this.#deps.secretBox.sealJson({ headers } satisfies StoredSecrets, `monitor:${monitorId}`) : null,
    };
  }

  async createMonitor(input: unknown): Promise<MonitorView> {
    const v = parse(MonitorCreateSchema, input);
    if (v.schedule.kind === "cron") v.schedule.tz ||= "UTC";
    this.#checkLimitsFor(v.kind, v.schedule, null);
    if (v.job) this.#checkTarget(v.job.url);
    const now = this.clock();
    const id = newId("mon");
    const channelIds = v.channelIds ? this.#validChannelIds(v.channelIds) : this.#rows<{ id: string }>(`SELECT id FROM channels WHERE is_default=1`).map((r) => r.id);
    const cfg: StoredConfig = { alert: v.alert };
    let secrets: string | null = null;
    if (v.job) ({ stored: cfg.job, secrets } = await this.#splitJob(v.job, id, null));
    if (v.kind === "heartbeat") cfg.heartbeat = { maxRuntimeSec: v.heartbeat?.maxRuntimeSec ?? null };
    const status: StoredStatus = v.paused ? "paused" : "new";
    const nextDue = v.kind === "job" && !v.paused ? nextAfter(v.schedule, now) : null;
    this.sql.exec(
      `INSERT INTO monitors(id, kind, name, description, tags, slug, badge_id, schedule, grace_s, status, next_due_at, config, secrets, channel_ids, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, v.kind, v.name, v.description, JSON.stringify(v.tags), newSlug(), newBadgeId(), JSON.stringify(v.schedule), v.graceSec, status,
      nextDue, JSON.stringify(cfg), secrets, JSON.stringify(channelIds), now, now,
    );
    if (nextDue !== null) await this.#ensureWake(nextDue);
    return this.#view(this.#monitor(id));
  }

  async updateMonitor(id: string, input: unknown): Promise<MonitorView> {
    const r = this.#monitor(id);
    const v = parse(MonitorUpdateSchema, input);
    if (v.job && r.kind !== "job") throw new EngineError("invalid", "heartbeat monitors do not take a job request");
    if (v.heartbeat && r.kind !== "heartbeat") throw new EngineError("invalid", "job monitors do not take heartbeat settings");
    const cfg = json<StoredConfig>(r.config, { alert: AlertRulesSchema.parse({}) });
    const st = this.#state(r);
    const schedule = v.schedule ?? st.schedule;
    if (v.schedule) this.#checkLimitsFor(r.kind, schedule, r.id);
    if (v.job) this.#checkTarget(v.job.url);
    let secrets = r.secrets;
    if (v.job) {
      const prev = r.secrets ? await this.#deps.secretBox.openJson<StoredSecrets>(r.secrets, `monitor:${r.id}`) : null;
      ({ stored: cfg.job, secrets } = await this.#splitJob(v.job, r.id, prev));
    }
    if (v.heartbeat) cfg.heartbeat = { maxRuntimeSec: v.heartbeat.maxRuntimeSec ?? null };
    if (v.alert) cfg.alert = AlertRulesSchema.parse({ ...cfg.alert, ...v.alert });
    const now = this.clock();
    let nextDue = r.next_due_at;
    if (v.schedule && isActive(st)) {
      if (r.kind === "job") nextDue = nextAfter(schedule, now);
      else if (r.status === "up") nextDue = nextAfter(schedule, r.last_ping_at ?? now);
    }
    const channelIds = v.channelIds ? this.#validChannelIds(v.channelIds) : json<string[]>(r.channel_ids, []);
    this.sql.exec(
      `UPDATE monitors SET name=?, description=?, tags=?, schedule=?, grace_s=?, config=?, secrets=?, channel_ids=?, next_due_at=?, updated_at=? WHERE id=?`,
      v.name ?? r.name, v.description ?? r.description, v.tags ? JSON.stringify(v.tags) : r.tags, JSON.stringify(schedule),
      v.graceSec ?? r.grace_s, JSON.stringify(cfg), secrets, JSON.stringify(channelIds), nextDue, now, r.id,
    );
    const view = this.#view(this.#monitor(id));
    await this.#ensureWake(wakeTime(this.#state(this.#monitor(id))));
    return view;
  }

  deleteMonitor(id: string): { deleted: true } {
    const r = this.#monitor(id);
    this.sql.exec(`DELETE FROM monitors WHERE id=?`, r.id);
    this.sql.exec(`UPDATE incidents SET ended_at=?, next_reminder_at=NULL WHERE monitor_id=? AND ended_at IS NULL`, this.clock(), r.id);
    this.sql.exec(`DELETE FROM outbox WHERE monitor_id=? AND state='pending'`, r.id);
    this.sql.exec(`DELETE FROM maintenance WHERE monitor_id=?`, r.id);
    return { deleted: true };
  }

  pauseMonitor(id: string): MonitorView {
    const r = this.#monitor(id);
    if (r.status !== "paused") {
      this.#writeState(r.id, { status: "paused", retryAt: null }, { retry_attempt: 0, run_scheduled_at: null });
      if (r.open_incident_id) this.sql.exec(`UPDATE incidents SET ended_at=?, next_reminder_at=NULL WHERE id=?`, this.clock(), r.open_incident_id);
      this.sql.exec(`UPDATE monitors SET open_incident_id=NULL WHERE id=?`, r.id);
    }
    return this.#view(this.#monitor(id));
  }

  async resumeMonitor(id: string): Promise<MonitorView> {
    const r = this.#monitor(id);
    if (r.suspended_reason) throw new EngineError("forbidden", `monitor is suspended (${r.suspended_reason}) and cannot be resumed`);
    if (r.status === "paused") {
      const now = this.clock();
      const st = this.#state(r);
      this.#writeState(r.id, { status: "new", consecutiveFailures: 0, nextDueAt: r.kind === "job" ? nextAfter(st.schedule, now) : null });
      await this.#ensureWake(wakeTime(this.#state(this.#monitor(id))));
    }
    return this.#view(this.#monitor(id));
  }

  rotateSlug(id: string): MonitorView {
    this.#monitor(id);
    this.sql.exec(`UPDATE monitors SET slug=?, updated_at=? WHERE id=?`, newSlug(), this.clock(), id);
    return this.#view(this.#monitor(id));
  }

  getMonitor(id: string): MonitorView { return this.#view(this.#monitor(id)); }

  listMonitors(opts: { tag?: string; kind?: "heartbeat" | "job" } = {}): MonitorView[] {
    let rows = this.#rows<MonitorRow>(`SELECT * FROM monitors ORDER BY created_at, rowid`);
    if (opts.kind) rows = rows.filter((r) => r.kind === opts.kind);
    if (opts.tag) rows = rows.filter((r) => json<string[]>(r.tags, []).includes(opts.tag!));
    return rows.map((r) => this.#view(r));
  }

  getSummary(): { total: number; byStatus: Record<string, number>; openIncidents: number } {
    const byStatus: Record<string, number> = {};
    const all = this.listMonitors();
    for (const m of all) byStatus[m.status] = (byStatus[m.status] ?? 0) + 1;
    const open = this.#one<{ n: number }>(`SELECT COUNT(*) n FROM incidents WHERE ended_at IS NULL`)!.n;
    return { total: all.length, byStatus, openIncidents: open };
  }

  getBadge(badgeId: string): { name: string; status: DisplayStatus } | null {
    const r = this.#one<MonitorRow>(`SELECT * FROM monitors WHERE badge_id=?`, badgeId);
    return r ? { name: r.name, status: displayStatus(this.#state(r), this.clock()) } : null;
  }

  listIncidents(opts: { monitorId?: string; limit?: number; open?: boolean } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const where: string[] = [];
    const b: unknown[] = [];
    if (opts.monitorId) { where.push("i.monitor_id=?"); b.push(opts.monitorId); }
    if (opts.open) where.push("i.ended_at IS NULL");
    return this.#rows<Row>(
      `SELECT i.*, m.name AS monitor_name FROM incidents i LEFT JOIN monitors m ON m.id=i.monitor_id ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY i.started_at DESC LIMIT ?`,
      ...b, limit,
    ).map((r) => ({
      id: r.id as string, monitorId: r.monitor_id as string, monitorName: (r.monitor_name as string | null) ?? null,
      startedAt: r.started_at as number, endedAt: r.ended_at as number | null, reason: r.reason as string,
    }));
  }

  // ───────────────────────────── channels ─────────────────────────────
  #channelView(r: { id: string; kind: ChannelKind; name: string; is_default: number; enabled: number; created_at: number }, config: Record<string, unknown>) {
    return { id: r.id, kind: r.kind, name: r.name, isDefault: r.is_default === 1, enabled: r.enabled === 1, createdAt: r.created_at, config: maskConfig(r.kind, config) };
  }

  #validateChannelConfig(kind: ChannelKind, config: unknown): Record<string, unknown> {
    const c = parse(ChannelConfigSchemas[kind] as z.ZodType, config) as Record<string, unknown>;
    if (kind === "webhook") {
      const g = checkUrl(c.url as string, this.#deps.guard);
      if (!g.ok) throw new EngineError("invalid", `config.url: ${g.reason}`);
    }
    return c;
  }

  async createChannel(input: unknown) {
    const v = parse(ChannelCreateSchema, input);
    const limits = this.getLimits();
    if (!limits.channelKinds.includes(v.kind)) throw new EngineError("limit", `${v.kind} alerts are not available on this account`, { limit: "channelKinds" });
    const n = this.#one<{ n: number }>(`SELECT COUNT(*) n FROM channels`)!.n;
    if (n >= limits.maxChannels) throw new EngineError("limit", `channel limit reached (${limits.maxChannels})`, { limit: "maxChannels" });
    const config = this.#validateChannelConfig(v.kind, v.config);
    const id = newId("chn");
    const now = this.clock();
    this.sql.exec(`INSERT INTO channels(id, kind, name, config, is_default, enabled, created_at) VALUES(?,?,?,?,?,1,?)`,
      id, v.kind, v.name, await this.#deps.secretBox.sealJson(config, `channel:${id}`), v.isDefault ? 1 : 0, now);
    if (v.attachToAll) {
      for (const m of this.#rows<{ id: string; channel_ids: string }>(`SELECT id, channel_ids FROM monitors`)) {
        const ids = json<string[]>(m.channel_ids, []);
        if (!ids.includes(id)) this.sql.exec(`UPDATE monitors SET channel_ids=? WHERE id=?`, JSON.stringify([...ids, id]), m.id);
      }
    }
    return this.#channelView({ id, kind: v.kind, name: v.name, is_default: v.isDefault ? 1 : 0, enabled: 1, created_at: now }, config);
  }

  async listChannels() {
    const rows = this.#rows<{ id: string; kind: ChannelKind; name: string; config: string; is_default: number; enabled: number; created_at: number }>(`SELECT * FROM channels ORDER BY created_at`);
    return Promise.all(rows.map(async (r) => this.#channelView(r, await this.#deps.secretBox.openJson(r.config, `channel:${r.id}`))));
  }

  async updateChannel(id: string, input: unknown) {
    const v = parse(ChannelUpdateSchema, input);
    const r = this.#one<{ id: string; kind: ChannelKind; name: string; config: string; is_default: number; enabled: number; created_at: number }>(`SELECT * FROM channels WHERE id=?`, id);
    if (!r) throw new EngineError("not_found", "channel not found");
    let config = await this.#deps.secretBox.openJson<Record<string, unknown>>(r.config, `channel:${r.id}`);
    if (v.config) {
      const merged: Record<string, unknown> = { ...v.config };
      for (const f of SECRET_FIELDS[r.kind]) if (typeof merged[f] === "string" && (merged[f] as string).includes(MASK)) merged[f] = config[f];
      config = this.#validateChannelConfig(r.kind, merged);
    }
    const name = v.name ?? r.name;
    const isDefault = v.isDefault === undefined ? r.is_default : v.isDefault ? 1 : 0;
    const enabled = v.enabled === undefined ? r.enabled : v.enabled ? 1 : 0;
    this.sql.exec(`UPDATE channels SET name=?, config=?, is_default=?, enabled=? WHERE id=?`, name, await this.#deps.secretBox.sealJson(config, `channel:${r.id}`), isDefault, enabled, r.id);
    return this.#channelView({ ...r, name, is_default: isDefault, enabled }, config);
  }

  deleteChannel(id: string): { deleted: true } {
    if (!this.#one(`SELECT 1 FROM channels WHERE id=?`, id)) throw new EngineError("not_found", "channel not found");
    this.sql.exec(`DELETE FROM channels WHERE id=?`, id);
    for (const m of this.#rows<{ id: string; channel_ids: string }>(`SELECT id, channel_ids FROM monitors`)) {
      const ids = json<string[]>(m.channel_ids, []);
      if (ids.includes(id)) this.sql.exec(`UPDATE monitors SET channel_ids=? WHERE id=?`, JSON.stringify(ids.filter((x) => x !== id)), m.id);
    }
    this.sql.exec(`DELETE FROM outbox WHERE channel_id=? AND state='pending'`, id);
    return { deleted: true };
  }

  async testChannel(id: string): Promise<{ ok: boolean; error: string | null }> {
    const r = this.#one<{ id: string; kind: ChannelKind; config: string }>(`SELECT * FROM channels WHERE id=?`, id);
    if (!r) throw new EngineError("not_found", "channel not found");
    if (!this.getLimits().channelKinds.includes(r.kind)) return { ok: false, error: `${r.kind} alerts are not available on this account` };
    const config = await this.#deps.secretBox.openJson<Record<string, unknown>>(r.config, `channel:${r.id}`);
    const res = await deliver(r.kind, config, { kind: "test", monitor: { id: "test", name: "Test", kind: "heartbeat" }, reason: "test", at: this.clock() },
      { fetch: this.fetchFn, guard: this.#deps.guard, email: this.email, now: this.clock });
    return { ok: res.ok, error: res.error };
  }

  listAlerts(opts: { limit?: number; monitorId?: string } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const rows = opts.monitorId
      ? this.#rows<Row>(`SELECT o.*, c.name AS channel_name, c.kind AS channel_kind FROM outbox o LEFT JOIN channels c ON c.id=o.channel_id WHERE o.monitor_id=? ORDER BY o.created_at DESC LIMIT ?`, opts.monitorId, limit)
      : this.#rows<Row>(`SELECT o.*, c.name AS channel_name, c.kind AS channel_kind FROM outbox o LEFT JOIN channels c ON c.id=o.channel_id ORDER BY o.created_at DESC LIMIT ?`, limit);
    return rows.map((r) => {
      const p = json<AlertPayload | null>(r.payload as string, null);
      return {
        id: r.id as string, kind: r.kind as AlertKind, state: r.state as "pending" | "sent" | "failed", attempts: r.attempts as number,
        nextAt: r.next_at as number | null, lastError: r.last_error as string | null, createdAt: r.created_at as number, updatedAt: r.updated_at as number,
        channel: { id: r.channel_id as string, name: (r.channel_name as string | null) ?? "(deleted)", kind: (r.channel_kind as string | null) ?? null },
        monitor: p ? p.monitor : null, reason: p?.reason ?? "",
      };
    });
  }

  // ───────────────────────────── maintenance ─────────────────────────────
  createMaintenance(input: unknown) {
    const v = parse(MaintenanceCreateSchema, input);
    if (v.monitorId) this.#monitor(v.monitorId);
    const id = newId("mnt");
    this.sql.exec(`INSERT INTO maintenance(id, monitor_id, starts_at, ends_at, reason) VALUES(?,?,?,?,?)`, id, v.monitorId, v.startsAt, v.endsAt, v.reason);
    return { id, ...v };
  }
  listMaintenance() {
    return this.#rows<Row>(`SELECT * FROM maintenance ORDER BY starts_at DESC`).map((r) => ({
      id: r.id as string, monitorId: r.monitor_id as string | null, startsAt: r.starts_at as number, endsAt: r.ends_at as number, reason: r.reason as string,
    }));
  }
  deleteMaintenance(id: string): { deleted: true } {
    if (!this.#one(`SELECT 1 FROM maintenance WHERE id=?`, id)) throw new EngineError("not_found", "maintenance window not found");
    this.sql.exec(`DELETE FROM maintenance WHERE id=?`, id);
    return { deleted: true };
  }

  // ───────────────────────────── API tokens ─────────────────────────────
  async createToken(input: unknown) {
    const v = parse(TokenCreateSchema, input);
    const token = newToken();
    const id = newId("tok");
    const now = this.clock();
    this.sql.exec(`INSERT INTO api_tokens(id, name, hash, prefix, scopes, created_at) VALUES(?,?,?,?,?,?)`, id, v.name, await sha256Hex(token), token.slice(0, 8), JSON.stringify(v.scopes), now);
    return { token, id, name: v.name, scopes: v.scopes, createdAt: now };
  }
  listTokens() {
    return this.#rows<Row>(`SELECT id, name, prefix, scopes, created_at, last_used_at FROM api_tokens ORDER BY created_at`).map((r) => ({
      id: r.id as string, name: r.name as string, prefix: r.prefix as string, scopes: json<Scope[]>(r.scopes as string, []),
      createdAt: r.created_at as number, lastUsedAt: r.last_used_at as number | null,
    }));
  }
  deleteToken(id: string): { deleted: true } {
    if (!this.#one(`SELECT 1 FROM api_tokens WHERE id=?`, id)) throw new EngineError("not_found", "token not found");
    this.sql.exec(`DELETE FROM api_tokens WHERE id=?`, id);
    return { deleted: true };
  }
  async verifyToken(token: string): Promise<{ id: string; scopes: Scope[] } | null> {
    if (!token.startsWith("clt_") || token.length > 100) return null;
    const r = this.#one<{ id: string; scopes: string; last_used_at: number | null }>(`SELECT id, scopes, last_used_at FROM api_tokens WHERE hash=?`, await sha256Hex(token));
    if (!r) return null;
    const now = this.clock();
    if (!r.last_used_at || now - r.last_used_at > 3_600_000) this.sql.exec(`UPDATE api_tokens SET last_used_at=? WHERE id=?`, now, r.id);
    return { id: r.id, scopes: json<Scope[]>(r.scopes, []) };
  }

  // ───────────────────────────── settings, limits, usage ─────────────────────────────
  getSettings() {
    return {
      instanceName: this.#setting("instance_name") ?? "cronlatch",
      historyMode: this.#historyMode(),
      signingSecretSet: this.#setting("signing_secret") !== null,
      emailConfigured: this.email !== null,
      emailProvider: this.email?.name ?? null,
    };
  }
  updateSettings(input: unknown) {
    const v = parse(SettingsUpdateSchema, input);
    if (v.instanceName) this.#putSetting("instance_name", v.instanceName);
    if (v.historyMode) this.#putSetting("history_mode", v.historyMode);
    return this.getSettings();
  }
  async revealSigningSecret(): Promise<{ secret: string }> { return { secret: await this.#signingSecret() }; }
  async rotateSigningSecret(): Promise<{ secret: string }> {
    const s = generateSigningSecret();
    this.#putSetting("signing_secret", await this.#deps.secretBox.seal(s, "settings:signing_secret"));
    return { secret: s };
  }

  getUsage() {
    const now = this.clock();
    const u = this.#usageNow(now);
    const c = this.#one<{ total: number; jobs: number }>(`SELECT COUNT(*) total, COALESCE(SUM(kind='job'),0) jobs FROM monitors`)!;
    return { period: u.period, pings: u.pings, runs: u.runs, monitors: c.total, jobs: c.jobs, channels: this.#one<{ n: number }>(`SELECT COUNT(*) n FROM channels`)!.n, limits: this.getLimits() };
  }

  /**
   * Replace this tenant's limits and reconcile: monitors over the new limits are suspended
   * (never deleted); monitors suspended by an earlier limit come back when allowed.
   */
  async setLimits(limits: Partial<Limits>): Promise<{ suspended: string[]; resumed: string[] }> {
    const merged: Limits = { ...(this.#deps.defaultLimits ?? DEFAULT_LIMITS), ...limits };
    this.#putSetting("limits", JSON.stringify(limits));
    this.#limits = merged;
    return this.reconcileLimits();
  }

  async reconcileLimits(): Promise<{ suspended: string[]; resumed: string[] }> {
    const limits = this.getLimits();
    const now = this.clock();
    const rows = this.#rows<MonitorRow>(`SELECT * FROM monitors ORDER BY created_at, rowid`);
    const suspended: string[] = [];
    const resumed: string[] = [];
    let total = 0;
    let jobs = 0;
    for (const r of rows) {
      const st = this.#state(r);
      let reason: string | null = null;
      if (minIntervalSec(st.schedule, now) < limits.minIntervalSec) reason = "interval";
      else if (total >= limits.maxMonitors || (r.kind === "job" && jobs >= limits.maxJobs)) reason = "limit";
      if (reason === null) { total++; if (r.kind === "job") jobs++; }
      const managed = r.suspended_reason === null || r.suspended_reason === "limit" || r.suspended_reason === "interval";
      if (!managed || reason === r.suspended_reason) continue;
      if (reason) {
        this.sql.exec(`UPDATE monitors SET suspended_reason=?, retry_at=NULL, retry_attempt=0, updated_at=? WHERE id=?`, reason, now, r.id);
        suspended.push(r.id);
      } else {
        const nextDue = r.kind === "job" && r.status !== "paused" ? nextAfter(st.schedule, now) : r.status === "up" ? nextAfter(st.schedule, now) : r.next_due_at;
        this.sql.exec(`UPDATE monitors SET suspended_reason=NULL, next_due_at=?, updated_at=? WHERE id=?`, nextDue, now, r.id);
        resumed.push(r.id);
      }
    }
    if (resumed.length) await this.#ensureWake(this.#nextWake());
    return { suspended, resumed };
  }

  // ───────────────────────────── export / import ─────────────────────────────
  async exportData(opts: { includeSecrets?: boolean } = {}) {
    const monitors = await Promise.all(this.#rows<MonitorRow>(`SELECT * FROM monitors ORDER BY created_at, rowid`).map(async (r) => {
      const v = this.#view(r);
      let job = v.job;
      if (job && opts.includeSecrets && r.secrets) job = { ...job, secretHeaders: (await this.#deps.secretBox.openJson<StoredSecrets>(r.secrets, `monitor:${r.id}`)).headers };
      return { id: v.id, kind: v.kind, name: v.name, description: v.description, tags: v.tags, schedule: v.schedule, graceSec: v.graceSec, job, heartbeat: v.heartbeat, alert: v.alert, channelIds: v.channelIds, paused: r.status === "paused", slug: v.slug };
    }));
    const channels = await Promise.all(this.#rows<{ id: string; kind: ChannelKind; name: string; config: string; is_default: number }>(`SELECT * FROM channels ORDER BY created_at`).map(async (r) => {
      const config = await this.#deps.secretBox.openJson<Record<string, unknown>>(r.config, `channel:${r.id}`);
      return { id: r.id, kind: r.kind, name: r.name, isDefault: r.is_default === 1, config: opts.includeSecrets ? config : maskConfig(r.kind, config) };
    }));
    return { format: "cronlatch-export", version: 1, exportedAt: new Date(this.clock()).toISOString(), includesSecrets: !!opts.includeSecrets, monitors, channels };
  }

  async importData(data: unknown, opts: { keepSlugs?: boolean } = {}): Promise<{ monitors: number; channels: number; skipped: string[] }> {
    const d = data as { format?: string; monitors?: unknown[]; channels?: unknown[] };
    if (!d || d.format !== "cronlatch-export") throw new EngineError("invalid", "not a cronlatch export file");
    const skipped: string[] = [];
    const idMap = new Map<string, string>();
    let channels = 0;
    for (const c of (d.channels ?? []) as { id: string; kind: ChannelKind; name: string; isDefault?: boolean; config: Record<string, unknown> }[]) {
      try {
        if (Object.values(c.config ?? {}).some((v) => typeof v === "string" && v.includes(MASK))) throw new Error("its secrets are not in this export (export with secrets to move channels)");
        const created = await this.createChannel({ kind: c.kind, name: c.name, config: c.config, isDefault: c.isDefault ?? true });
        idMap.set(c.id, created.id);
        channels++;
      } catch (err) { skipped.push(`channel ${c.name}: ${(err as Error).message}`); }
    }
    let monitors = 0;
    for (const m of (d.monitors ?? []) as Record<string, any>[]) {
      try {
        const created = await this.createMonitor({
          kind: m.kind, name: m.name, description: m.description, tags: m.tags, schedule: m.schedule, graceSec: m.graceSec,
          job: m.job ?? undefined, heartbeat: m.heartbeat ?? undefined, alert: m.alert, paused: m.paused,
          channelIds: ((m.channelIds ?? []) as string[]).map((x) => idMap.get(x)).filter(Boolean),
        });
        if (opts.keepSlugs && typeof m.slug === "string" && /^[0-9A-Za-z]{16,64}$/.test(m.slug) && !this.#one(`SELECT 1 FROM monitors WHERE slug=?`, m.slug))
          this.sql.exec(`UPDATE monitors SET slug=? WHERE id=?`, m.slug, created.id);
        monitors++;
      } catch (err) { skipped.push(`monitor ${m.name}: ${(err as Error).message}`); }
    }
    return { monitors, channels, skipped };
  }
}
