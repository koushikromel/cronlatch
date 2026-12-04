// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Standard Webhooks (https://www.standardwebhooks.com) signatures, used for
 * signed job requests and webhook alert deliveries. Receivers can verify with
 * any Standard Webhooks library or with cronlatch's SDK helpers.
 */
import { b64decode, b64encode, randomString, timingSafeEqual } from "./ids";

export function generateSigningSecret(): string {
  return `whsec_${b64encode(crypto.getRandomValues(new Uint8Array(24)))}`;
}

function secretBytes(secret: string): Uint8Array {
  return b64decode(secret.startsWith("whsec_") ? secret.slice(6) : secret);
}

async function hmac(secret: string, content: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secretBytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(content));
  return b64encode(new Uint8Array(sig));
}

export async function signPayload(secret: string, id: string, timestampSec: number, body: string): Promise<string> {
  return `v1,${await hmac(secret, `${id}.${timestampSec}.${body}`)}`;
}

export async function signedHeaders(secret: string, body: string, opts: { id?: string; nowMs?: number } = {}): Promise<Record<string, string>> {
  const id = opts.id ?? `msg_${randomString(24)}`;
  const ts = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  return { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": await signPayload(secret, id, ts, body) };
}

export async function verifySignature(
  secret: string,
  headers: { id: string | null; timestamp: string | null; signature: string | null },
  body: string,
  opts: { toleranceSec?: number; nowMs?: number } = {},
): Promise<boolean> {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  const ts = Number(timestamp);
  const now = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  if (Math.abs(now - ts) > (opts.toleranceSec ?? 300)) return false;
  const expected = await signPayload(secret, id, ts, body);
  return signature.split(" ").some((s) => timingSafeEqual(s, expected));
}
