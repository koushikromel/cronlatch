// SPDX-License-Identifier: AGPL-3.0-or-later
import { CHANNEL_KINDS, type ChannelKind } from "./notify/channels";

/**
 * Generic resource limits. The self-hosted server uses generous defaults (overridable
 * with env vars); a multi-tenant host can push its own limits per tenant with `setLimits`.
 */
export interface Limits {
  maxMonitors: number;
  maxJobs: number;
  minIntervalSec: number;
  retentionDays: number;
  maxChannels: number;
  channelKinds: ChannelKind[];
  /** null = no monthly cap */
  monthlyPings: number | null;
  monthlyRuns: number | null;
  pingsPerMinutePerMonitor: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxMonitors: 1000,
  maxJobs: 1000,
  minIntervalSec: 60,
  retentionDays: 30,
  maxChannels: 50,
  channelKinds: [...CHANNEL_KINDS],
  monthlyPings: null,
  monthlyRuns: null,
  pingsPerMinutePerMonitor: 60,
};

export function limitsFromEnv(env: Record<string, unknown>): Limits {
  const num = (k: string, d: number) => {
    const v = env[k];
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
    return Number.isFinite(n) && n >= 0 ? n : d;
  };
  return {
    ...DEFAULT_LIMITS,
    maxMonitors: num("LIMIT_MAX_MONITORS", DEFAULT_LIMITS.maxMonitors),
    maxJobs: num("LIMIT_MAX_JOBS", DEFAULT_LIMITS.maxJobs),
    minIntervalSec: num("LIMIT_MIN_INTERVAL_SEC", DEFAULT_LIMITS.minIntervalSec),
    retentionDays: num("RETENTION_DAYS", DEFAULT_LIMITS.retentionDays),
  };
}
