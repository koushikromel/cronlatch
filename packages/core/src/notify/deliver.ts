// SPDX-License-Identifier: AGPL-3.0-or-later
import type { EmailSender } from "../email";
import { guardedFetch, type FetchFn } from "../fetcher";
import type { GuardOptions } from "../guard";
import { signedHeaders } from "../signing";
import type { ChannelKind } from "./channels";
import { formatAlert, type AlertPayload } from "./format";

export interface DeliverDeps {
  fetch: FetchFn;
  guard: GuardOptions;
  email: EmailSender | null;
  now?: () => number;
}

export interface DeliverResult { ok: boolean; error: string | null; subrequests: number }

async function post(deps: DeliverDeps, url: string, body: unknown, headers: Record<string, string> = {}, guard: GuardOptions = {}): Promise<DeliverResult> {
  const json = JSON.stringify(body);
  const r = await guardedFetch(
    { url, method: "POST", headers: { "content-type": "application/json", ...headers }, body: json, timeoutMs: 10000 },
    { fetch: deps.fetch, guard, maxRedirects: 0, maxBytes: 2048, now: deps.now },
  );
  if (!r.ok) return { ok: false, error: r.error, subrequests: r.subrequests };
  if (r.status! < 200 || r.status! >= 300) return { ok: false, error: `HTTP ${r.status}: ${r.body.slice(0, 200)}`, subrequests: r.subrequests };
  return { ok: true, error: null, subrequests: r.subrequests };
}

export async function deliver(kind: ChannelKind, config: Record<string, any>, alert: AlertPayload, deps: DeliverDeps): Promise<DeliverResult> {
  const f = formatAlert(alert);
  const link = alert.url ? `\n${alert.url}` : "";
  switch (kind) {
    case "telegram":
      return post(deps, `https://api.telegram.org/bot${config.botToken}/sendMessage`, {
        chat_id: config.chatId, text: `${f.emoji} ${f.title}\n\n${f.text}${link}`, disable_web_page_preview: true,
      });
    case "slack":
      return post(deps, config.webhookUrl, { text: `${f.emoji} *${f.title}*\n${f.text}${link}` });
    case "discord":
      return post(deps, config.webhookUrl, {
        username: "cronlatch",
        embeds: [{ title: `${f.emoji} ${f.title}`, description: `${f.text}${link}`.slice(0, 4000), color: f.color, timestamp: new Date(alert.at).toISOString() }],
      });
    case "webhook": {
      const body = { type: `monitor.${alert.kind}`, at: new Date(alert.at).toISOString(), monitor: alert.monitor, reason: alert.reason, incidentId: alert.incidentId ?? null, url: alert.url ?? null, title: f.title, text: f.text };
      const json = JSON.stringify(body);
      const headers = config.secret ? await signedHeaders(config.secret, json, { nowMs: deps.now?.() }) : {};
      return post(deps, config.url, body, headers, deps.guard);
    }
    case "email": {
      if (!deps.email) return { ok: false, error: "email is not configured on this instance", subrequests: 0 };
      try {
        await deps.email.send({ to: config.to, subject: `${f.emoji} ${f.title}`, text: `${f.text}${link}\n\n— cronlatch` });
        return { ok: true, error: null, subrequests: 1 };
      } catch (err) {
        return { ok: false, error: (err as Error).message, subrequests: 1 };
      }
    }
  }
}
