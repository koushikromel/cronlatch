// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from "zod";
import { AssertionSchema } from "./assertions";
import { CHANNEL_KINDS } from "./notify/channels";
import { cronError } from "./schedule";

export const ScheduleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("period"), periodSec: z.number().int().min(60).max(366 * 86400) }),
  z
    .object({ kind: z.literal("cron"), cron: z.string().trim().min(1).max(120), tz: z.string().max(64).default("UTC") })
    .superRefine((v, ctx) => {
      const err = cronError(v.cron, v.tz);
      if (err) ctx.addIssue({ code: "custom", message: err, path: ["cron"] });
    }),
]);

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "webhook-id", "webhook-timestamp", "webhook-signature"]);
const HeadersSchema = z
  .record(z.string(), z.string().max(4000))
  .refine((h) => Object.keys(h).length <= 30, "at most 30 headers")
  .refine((h) => Object.keys(h).every((k) => HEADER_NAME.test(k)), "invalid header name")
  .refine((h) => Object.keys(h).every((k) => !FORBIDDEN_HEADERS.has(k.toLowerCase())), "this header is set by cronlatch and cannot be overridden");

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;

export const JobSpecSchema = z.object({
  url: z.string().url().max(2000),
  method: z.enum(HTTP_METHODS).default("GET"),
  headers: HeadersSchema.default({}),
  /** Write-only. Values are sealed at rest and masked on read; send the mask back to keep a value. */
  secretHeaders: HeadersSchema.default({}),
  body: z.string().max(65536).optional(),
  timeoutMs: z.number().int().min(1000).max(30000).default(10000),
  retries: z.number().int().min(0).max(5).default(2),
  retryBackoffSec: z.number().int().min(5).max(3600).default(30),
  assertions: z.array(AssertionSchema).max(10).default([]),
  sign: z.boolean().default(true),
});
export type JobSpecInput = z.input<typeof JobSpecSchema>;
export type JobSpec = z.output<typeof JobSpecSchema>;

export const HeartbeatSpecSchema = z.object({
  /** How long a started run may take before it counts as failed. Defaults to the grace period. */
  maxRuntimeSec: z.number().int().min(1).max(7 * 86400).nullable().default(null),
});

export const AlertRulesSchema = z.object({
  failureThreshold: z.number().int().min(1).max(10).default(1),
  notifyRecovery: z.boolean().default(true),
  remindEveryMin: z.number().int().min(0).max(10080).default(0),
});
export type AlertRules = z.output<typeof AlertRulesSchema>;

const Name = z.string().trim().min(1).max(100);
const Tags = z.array(z.string().trim().min(1).max(30).regex(/^[\w.:-]+$/, "tags may use letters, digits, _ . : -")).max(10);

export const MonitorCreateSchema = z
  .object({
    kind: z.enum(["heartbeat", "job"]),
    name: Name,
    description: z.string().max(500).default(""),
    tags: Tags.default([]),
    schedule: ScheduleSchema,
    graceSec: z.number().int().min(0).max(7 * 86400).default(300),
    job: JobSpecSchema.optional(),
    heartbeat: HeartbeatSpecSchema.optional(),
    alert: AlertRulesSchema.default({ failureThreshold: 1, notifyRecovery: true, remindEveryMin: 0 }),
    channelIds: z.array(z.string().max(40)).max(20).optional(),
    paused: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "job" && !v.job) ctx.addIssue({ code: "custom", path: ["job"], message: "job monitors need a job request" });
    if (v.kind === "heartbeat" && v.job) ctx.addIssue({ code: "custom", path: ["job"], message: "heartbeat monitors do not take a job request" });
  });
export type MonitorCreateInput = z.input<typeof MonitorCreateSchema>;
export type MonitorCreate = z.output<typeof MonitorCreateSchema>;

export const MonitorUpdateSchema = z.object({
  name: Name.optional(),
  description: z.string().max(500).optional(),
  tags: Tags.optional(),
  schedule: ScheduleSchema.optional(),
  graceSec: z.number().int().min(0).max(7 * 86400).optional(),
  job: JobSpecSchema.optional(),
  heartbeat: HeartbeatSpecSchema.optional(),
  alert: AlertRulesSchema.partial().optional(),
  channelIds: z.array(z.string().max(40)).max(20).optional(),
});
export type MonitorUpdateInput = z.input<typeof MonitorUpdateSchema>;

export const ChannelCreateSchema = z.object({
  kind: z.enum(CHANNEL_KINDS),
  name: Name,
  config: z.record(z.string(), z.unknown()),
  /** Attach to newly created monitors automatically. */
  isDefault: z.boolean().default(true),
  /** Also attach to every existing monitor. */
  attachToAll: z.boolean().default(false),
});
export type ChannelCreateInput = z.input<typeof ChannelCreateSchema>;
export const ChannelUpdateSchema = z.object({ name: Name.optional(), config: z.record(z.string(), z.unknown()).optional(), isDefault: z.boolean().optional(), enabled: z.boolean().optional() });

export const MaintenanceCreateSchema = z
  .object({ monitorId: z.string().max(40).nullable().default(null), startsAt: z.number().int(), endsAt: z.number().int(), reason: z.string().max(200).default("") })
  .refine((v) => v.endsAt > v.startsAt, "endsAt must be after startsAt");

export const TokenCreateSchema = z.object({ name: Name, scopes: z.array(z.enum(["read", "write"])).min(1).default(["read", "write"]) });

export const SettingsUpdateSchema = z.object({
  instanceName: z.string().trim().min(1).max(60).optional(),
  historyMode: z.enum(["full", "changes"]).optional(),
});

export type Scope = "read" | "write";
