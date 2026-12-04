// SPDX-License-Identifier: MIT
// Standard Webhooks verification (https://www.standardwebhooks.com/), dependency-free.

const enc = new TextEncoder();

function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64encode(b: ArrayBuffer): string {
  let s = "";
  for (const x of new Uint8Array(b)) s += String.fromCharCode(x);
  return btoa(s);
}
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function sign(secret: string, id: string, timestamp: number | string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", b64decode(secret.replace(/^whsec_/, "")) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `v1,${b64encode(await crypto.subtle.sign("HMAC", key, enc.encode(`${id}.${timestamp}.${body}`)))}`;
}

export interface VerifyOptions {
  /** Your signing secret (`whsec_…`), from Settings → Request signing. */
  secret: string;
  /** `webhook-id` header. */
  id: string | null | undefined;
  /** `webhook-timestamp` header (seconds). */
  timestamp: string | null | undefined;
  /** `webhook-signature` header (space-separated `v1,<base64>` values). */
  signature: string | null | undefined;
  /** The raw request body, exactly as received. */
  body: string;
  /** Reject messages older or newer than this many seconds (default 300). */
  toleranceSec?: number;
  /** Override the clock (ms), for tests. */
  now?: number;
}

/** Verify a Standard Webhooks signature. Returns false (never throws) for anything invalid. */
export async function verifySignature(o: VerifyOptions): Promise<boolean> {
  if (!o.secret || !o.id || !o.timestamp || !o.signature) return false;
  const ts = Number(o.timestamp);
  if (!Number.isInteger(ts)) return false;
  const now = Math.floor((o.now ?? Date.now()) / 1000);
  if (Math.abs(now - ts) > (o.toleranceSec ?? 300)) return false;
  let expected: string;
  try { expected = await sign(o.secret, o.id, o.timestamp, o.body); } catch { return false; }
  return o.signature.split(" ").some((s) => s.startsWith("v1,") && constantTimeEqual(s, expected));
}

/**
 * Verify a Fetch API `Request` (Workers, Deno, Bun, Node 18+, Next.js route handlers).
 * Reads a clone of the body, so the original request can still be consumed.
 */
export async function verifyRequest(request: Request, secret: string, opts: { toleranceSec?: number; now?: number } = {}): Promise<boolean> {
  const h = request.headers;
  return verifySignature({
    secret, id: h.get("webhook-id"), timestamp: h.get("webhook-timestamp"), signature: h.get("webhook-signature"),
    body: await request.clone().text(), ...opts,
  });
}
