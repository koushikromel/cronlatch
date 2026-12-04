// SPDX-License-Identifier: MIT
// Typed client for the cronlatch HTTP API (/api/v1). Works in Node 18+, Workers, Deno, Bun and browsers.

export type Status = "new" | "up" | "down" | "paused" | "late" | "running" | "suspended";
export type Schedule = { kind: "period"; periodSec: number } | { kind: "cron"; cron: string; tz?: string };
export type Assertion =
  | { type: "status"; in: number[] }
  | { type: "body_contains"; value: string }
  | { type: "body_not_contains"; value: string }
  | { type: "body_regex"; pattern: string }
  | { type: "json_path"; path: string; equals: string | number | boolean | null }
  | { type: "max_duration"; ms: number };

export interface JobSpec {
  url: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  headers?: Record<string, string>;
  /** Write-only; masked when read back. Send the mask back unchanged to keep a value. */
  secretHeaders?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  retries?: number;
  retryBackoffSec?: number;
  assertions?: Assertion[];
  sign?: boolean;
}
export interface AlertRules { failureThreshold?: number; notifyRecovery?: boolean; remindEveryMin?: number }

export interface MonitorInput {
  kind: "heartbeat" | "job";
  name: string;
  description?: string;
  tags?: string[];
  schedule: Schedule;
  graceSec?: number;
  job?: JobSpec;
  heartbeat?: { maxRuntimeSec?: number | null };
  alert?: AlertRules;
  channelIds?: string[];
  paused?: boolean;
}
export type MonitorUpdate = Partial<Omit<MonitorInput, "kind" | "paused">>;

export interface Monitor {
  id: string; kind: "heartbeat" | "job"; name: string; description: string; tags: string[];
  slug: string; badgeId: string; schedule: Schedule; scheduleText: string; graceSec: number;
  status: Status; suspendedReason: string | null;
  lastPingAt: number | null; lastStartAt: number | null; lastDurationMs: number | null; lastResult: string | null;
  nextDueAt: number | null; consecutiveFailures: number; openIncidentId: string | null; retryAt: number | null;
  job: Required<Omit<JobSpec, "body">> & { body?: string } | null;
  heartbeat: { maxRuntimeSec: number | null } | null;
  alert: Required<AlertRules>; channelIds: string[];
  usage: { period: string | null; pings: number; runs: number };
  createdAt: number; updatedAt: number;
  pingUrl: string | null; badgeUrl: string;
}
export interface MonitorEvent { monitorId: string; ts: number; seq: number; type: string; ok: boolean | null; statusCode: number | null; durationMs: number | null; exitCode: number | null; detail: string | null }
export interface RunReport { ok: boolean; statusCode: number | null; durationMs: number; failures: string[]; attempt: number; retryAt: number | null; body: string }
export type ChannelKind = "telegram" | "slack" | "discord" | "webhook" | "email";
export interface Channel { id: string; kind: ChannelKind; name: string; isDefault: boolean; enabled: boolean; createdAt: number; config: Record<string, unknown> }
export interface ChannelInput { kind: ChannelKind; name: string; config: Record<string, unknown>; isDefault?: boolean; attachToAll?: boolean }
export interface Meta { name: string; version: string; mode: string; authenticated: boolean; scopes?: string[]; [k: string]: unknown }

export interface Problem { type: string; title: string; status: number; code: string; detail: string; [k: string]: unknown }

export class CronlatchError extends Error {
  readonly status: number;
  readonly code: string;
  readonly problem: Problem;
  constructor(problem: Problem) {
    super(problem.detail || problem.title);
    this.name = "CronlatchError";
    this.status = problem.status;
    this.code = problem.code;
    this.problem = problem;
  }
}

export interface ClientOptions {
  /** Base URL of your instance, e.g. https://cronlatch.example.workers.dev */
  url: string;
  /** API token (`clt_…`) or the admin token. */
  token: string;
  fetch?: typeof fetch;
  /** Request timeout (default 30 s). */
  timeoutMs?: number;
}

export class Cronlatch {
  readonly url: string;
  #token: string;
  #fetch: typeof fetch;
  #timeout: number;

  constructor(opts: ClientOptions) {
    if (!opts.url) throw new Error("cronlatch: url is required");
    this.url = opts.url.replace(/\/+$/, "");
    this.#token = opts.token;
    this.#fetch = opts.fetch ?? ((...a) => fetch(...a));
    this.#timeout = opts.timeoutMs ?? 30_000;
  }

  async request<T>(method: string, path: string, body?: unknown, query?: Record<string, string | number | boolean | undefined>): Promise<T> {
    const q = query ? Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&") : "";
    const res = await this.#fetch(`${this.url}/api/v1${path}${q ? `?${q}` : ""}`, {
      method,
      headers: { authorization: `Bearer ${this.#token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.#timeout),
    });
    const text = await res.text();
    let data: unknown = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!res.ok) {
      const p = (data && typeof data === "object" ? data : {}) as Partial<Problem>;
      throw new CronlatchError({ type: p.type ?? "about:blank", title: p.title ?? res.statusText, status: res.status, code: p.code ?? "error", detail: p.detail ?? (text.slice(0, 300) || `HTTP ${res.status}`), ...p } as Problem);
    }
    return data as T;
  }

  meta() { return this.request<Meta>("GET", "/meta"); }
  health() { return this.#fetch(`${this.url}/healthz`, { signal: AbortSignal.timeout(this.#timeout) }).then((r) => r.json() as Promise<{ ok: boolean; version: string }>); }

  readonly monitors = {
    list: (filter: { tag?: string; kind?: "heartbeat" | "job" } = {}) => this.request<Monitor[]>("GET", "/monitors", undefined, filter),
    get: (id: string) => this.request<Monitor>("GET", `/monitors/${encodeURIComponent(id)}`),
    create: (input: MonitorInput) => this.request<Monitor>("POST", "/monitors", input),
    update: (id: string, patch: MonitorUpdate) => this.request<Monitor>("PATCH", `/monitors/${encodeURIComponent(id)}`, patch),
    delete: (id: string) => this.request<{ deleted: true }>("DELETE", `/monitors/${encodeURIComponent(id)}`),
    pause: (id: string) => this.request<Monitor>("POST", `/monitors/${encodeURIComponent(id)}/pause`, {}),
    resume: (id: string) => this.request<Monitor>("POST", `/monitors/${encodeURIComponent(id)}/resume`, {}),
    run: (id: string) => this.request<RunReport>("POST", `/monitors/${encodeURIComponent(id)}/run`, {}),
    rotateKey: (id: string) => this.request<Monitor>("POST", `/monitors/${encodeURIComponent(id)}/rotate-key`, {}),
    events: (id: string, opts: { before?: number; limit?: number } = {}) => this.request<{ events: MonitorEvent[]; nextBefore: number | null }>("GET", `/monitors/${encodeURIComponent(id)}/events`, undefined, opts),
  };

  readonly channels = {
    list: () => this.request<Channel[]>("GET", "/channels"),
    create: (input: ChannelInput) => this.request<Channel>("POST", "/channels", input),
    update: (id: string, patch: Partial<Omit<ChannelInput, "kind" | "attachToAll">> & { enabled?: boolean }) => this.request<Channel>("PATCH", `/channels/${encodeURIComponent(id)}`, patch),
    delete: (id: string) => this.request<{ deleted: true }>("DELETE", `/channels/${encodeURIComponent(id)}`),
    test: (id: string) => this.request<{ ok: boolean; error?: string }>("POST", `/channels/${encodeURIComponent(id)}/test`, {}),
  };

  exportData(opts: { secrets?: boolean } = {}) { return this.request<Record<string, unknown>>("GET", "/export", undefined, { secrets: opts.secrets || undefined }); }
  importData(data: unknown, opts: { keepSlugs?: boolean } = {}) { return this.request<{ monitors: number; channels: number; skipped: string[] }>("POST", "/import", data, { keepSlugs: opts.keepSlugs || undefined }); }
  cronPreview(cron: string, tz = "UTC", n = 5) { return this.request<{ valid: boolean; error: string | null; description: string | null; runs: string[] }>("GET", "/tools/cron-preview", undefined, { cron, tz, n }); }

  /**
   * Create or update a monitor by name, so CI and infrastructure code can declare monitors
   * idempotently. Returns the monitor and whether it was created.
   */
  async ensureMonitor(input: MonitorInput): Promise<{ monitor: Monitor; created: boolean }> {
    const existing = (await this.monitors.list()).find((m) => m.name === input.name && m.kind === input.kind);
    if (!existing) return { monitor: await this.monitors.create(input), created: true };
    const { kind: _k, paused: _p, ...patch } = input;
    return { monitor: await this.monitors.update(existing.id, patch), created: false };
  }
}
