// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FetchFn } from "./fetcher";

export interface EmailMessage { to: string[]; subject: string; text: string; html?: string }
export interface EmailSender { readonly name: string; send(msg: EmailMessage): Promise<void> }

/** Resend (https://resend.com) HTTP API. */
export function resendSender(apiKey: string, from: string, fetchFn: FetchFn = fetch): EmailSender {
  return {
    name: "resend",
    async send(msg) {
      const res = await fetchFn("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html }),
      });
      if (!res.ok) throw new Error(`Resend returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
    },
  };
}

/** Minimal shape of Cloudflare's `send_email` binding (Email Sending). */
export interface SendEmailBinding {
  send(msg: { to: string | string[]; from: string; subject: string; text?: string; html?: string }): Promise<unknown>;
}

/** Cloudflare Email Sending binding. On the Workers Free plan it only delivers to verified addresses. */
export function cloudflareEmailSender(binding: SendEmailBinding, from: string): EmailSender {
  return {
    name: "cloudflare",
    async send(msg) {
      await binding.send({ to: msg.to, from, subject: msg.subject, text: msg.text, ...(msg.html ? { html: msg.html } : {}) });
    },
  };
}
