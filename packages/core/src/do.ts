// SPDX-License-Identifier: AGPL-3.0-or-later
import { DurableObject } from "cloudflare:workers";
import { cloudflareEmailSender, resendSender, type EmailSender, type SendEmailBinding } from "./email";
import { Engine, EngineError, type EngineDeps } from "./engine/engine";
import type { Signal } from "./engine/logic";
import { limitsFromEnv } from "./limits";
import { SecretBox } from "./secretbox";

/** Engine methods callable through `invoke`. Anything not listed here is not reachable over RPC. */
export const ENGINE_METHODS = [
  "listMonitors", "getMonitor", "createMonitor", "updateMonitor", "deleteMonitor", "pauseMonitor", "resumeMonitor",
  "rotateSlug", "runNow", "listEvents", "listRecentEvents", "listIncidents", "getSummary", "getBadge",
  "createChannel", "listChannels", "updateChannel", "deleteChannel", "testChannel", "listAlerts",
  "createMaintenance", "listMaintenance", "deleteMaintenance",
  "createToken", "listTokens", "deleteToken", "verifyToken",
  "getSettings", "updateSettings", "revealSigningSecret", "rotateSigningSecret",
  "getUsage", "getLimits", "setLimits", "reconcileLimits", "exportData", "importData", "nextWakeAt",
] as const;
export type EngineMethod = (typeof ENGINE_METHODS)[number];
export type InvokeResult<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; details?: unknown } };
type Method<K extends EngineMethod> = Engine[K] extends (...a: infer A) => infer R ? (...args: A) => Promise<InvokeResult<Awaited<R>>> : never;
/** Typed view of a tenant's engine over RPC. */
export type EngineClient = { [K in EngineMethod]: Method<K> } & {
  ping(slug: string, signal: Signal, body?: string | null): Promise<import("./engine/engine").PingResult>;
};
interface InvokeTarget {
  invoke(method: string, args: unknown[]): Promise<unknown>;
  ping(slug: string, signal: Signal, body?: string | null): Promise<unknown>;
}
/** Wrap a Durable Object stub (or anything with `invoke`/`ping`) in a typed client. */
export function engineClient(stub: unknown): EngineClient {
  const t = stub as InvokeTarget;
  return new Proxy({} as EngineClient, {
    get(o, prop: string) {
      if (Reflect.has(o, prop)) return Reflect.get(o, prop);
      if (prop === "ping") return (slug: string, signal: Signal, body: string | null = null) => t.ping(slug, signal, body);
      if (prop === "then") return undefined;
      return (...args: unknown[]) => t.invoke(prop, args);
    },
  });
}

const methodSet = new Set<string>(ENGINE_METHODS);

export interface CoreEnv {
  ENCRYPTION_KEY?: string;
  PUBLIC_URL?: string;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  EMAIL?: SendEmailBinding;
  ALLOW_PRIVATE_TARGETS?: string;
  BLOCKED_HOSTS?: string;
  MAX_SUBREQUESTS_PER_TICK?: string;
  [k: string]: unknown;
}

export function emailFromEnv(env: CoreEnv): EmailSender | null {
  if (env.RESEND_API_KEY && env.EMAIL_FROM) return resendSender(env.RESEND_API_KEY, env.EMAIL_FROM);
  if (env.EMAIL && env.EMAIL_FROM) return cloudflareEmailSender(env.EMAIL, env.EMAIL_FROM);
  return null;
}

/**
 * One instance = one tenant. Self-hosted cronlatch uses a single instance named "main".
 * Hosts can subclass and override `engineDeps()` to change limits, email, guard, etc.
 */
export class CronlatchDO<E extends CoreEnv = CoreEnv> extends DurableObject<E> {
  engine!: Engine;

  constructor(ctx: DurableObjectState, env: E) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.engine = new Engine(this.engineDeps());
    });
  }

  protected engineDeps(): EngineDeps {
    const env = this.env;
    if (!env.ENCRYPTION_KEY) throw new Error("ENCRYPTION_KEY secret is not set");
    const publicHost = env.PUBLIC_URL ? (() => { try { return new URL(env.PUBLIC_URL!).hostname; } catch { return null; } })() : null;
    return {
      sql: this.ctx.storage.sql,
      alarms: { getAlarm: () => this.ctx.storage.getAlarm(), setAlarm: (t) => this.ctx.storage.setAlarm(t) },
      secretBox: new SecretBox(env.ENCRYPTION_KEY),
      fetch: (input, init) => fetch(input, init),
      email: emailFromEnv(env),
      guard: {
        allowPrivate: env.ALLOW_PRIVATE_TARGETS === "true",
        blockedHosts: [...(publicHost ? [publicHost] : []), ...(env.BLOCKED_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean)],
      },
      defaultLimits: limitsFromEnv(env),
      publicUrl: env.PUBLIC_URL ?? null,
      maxSubrequestsPerTick: Number(env.MAX_SUBREQUESTS_PER_TICK) || 40,
    };
  }

  override async alarm(): Promise<void> {
    await this.engine.tick();
  }

  async ping(slug: string, signal: Signal, body: string | null = null) {
    return this.engine.ping(slug, signal, { body });
  }

  async invoke(method: string, args: unknown[]): Promise<InvokeResult<unknown>> {
    if (!methodSet.has(method)) return { ok: false, error: { code: "not_found", message: `unknown method ${method}` } };
    try {
      const fn = this.engine[method as EngineMethod] as (...a: unknown[]) => unknown;
      const data = await fn.apply(this.engine, Array.isArray(args) ? args : []);
      return { ok: true, data };
    } catch (err) {
      if (err instanceof EngineError) return { ok: false, error: { code: err.code, message: err.message, details: err.details } };
      console.error("engine error", method, err);
      return { ok: false, error: { code: "internal", message: "internal error" } };
    }
  }
}
