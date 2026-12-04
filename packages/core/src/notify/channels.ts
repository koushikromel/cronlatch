// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from "zod";

export const CHANNEL_KINDS = ["telegram", "slack", "discord", "webhook", "email"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

const httpsUrlOn = (hosts: string[], pathPrefix: string, label: string) =>
  z.string().max(500).refine((u) => {
    try {
      const x = new URL(u);
      return x.protocol === "https:" && hosts.includes(x.hostname) && x.pathname.startsWith(pathPrefix);
    } catch { return false; }
  }, `must be a ${label} URL`);

export const ChannelConfigSchemas = {
  telegram: z.object({ botToken: z.string().regex(/^\d+:[A-Za-z0-9_-]{20,}$/, "must look like 123456:ABC..."), chatId: z.string().regex(/^-?\d+$|^@[A-Za-z0-9_]{4,}$/, "numeric chat id or @channel") }),
  slack: z.object({ webhookUrl: httpsUrlOn(["hooks.slack.com"], "/services/", "Slack incoming webhook") }),
  discord: z.object({ webhookUrl: httpsUrlOn(["discord.com", "discordapp.com", "canary.discord.com", "ptb.discord.com"], "/api/webhooks/", "Discord webhook") }),
  webhook: z.object({ url: z.string().url().max(500), secret: z.string().optional() }),
  email: z.object({ to: z.array(z.string().email()).min(1).max(10) }),
} satisfies Record<ChannelKind, z.ZodType>;

/** Fields that are secrets: masked on read, kept when the masked value is sent back. */
export const SECRET_FIELDS: Record<ChannelKind, string[]> = {
  telegram: ["botToken"], slack: ["webhookUrl"], discord: ["webhookUrl"], webhook: ["secret"], email: [],
};

export const MASK = "••••••••";

export function maskConfig(kind: ChannelKind, config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  for (const f of SECRET_FIELDS[kind]) if (typeof out[f] === "string" && out[f]) {
    const v = out[f] as string;
    out[f] = f === "webhookUrl" ? `${new URL(v).origin}/${MASK}` : `${MASK}${v.slice(-4)}`;
  }
  return out;
}
