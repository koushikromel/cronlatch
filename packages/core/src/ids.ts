// SPDX-License-Identifier: AGPL-3.0-or-later
export const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Uniformly random string from `alphabet` using rejection sampling. */
export function randomString(length: number, alphabet: string = BASE62): string {
  const n = alphabet.length;
  const limit = 256 - (256 % n);
  let out = "";
  while (out.length < length) {
    const buf = crypto.getRandomValues(new Uint8Array(length * 2));
    for (const b of buf) {
      if (b < limit) out += alphabet[b % n];
      if (out.length === length) break;
    }
  }
  return out;
}

export const newId = (prefix: string): string => `${prefix}_${randomString(12, BASE32)}`;
/** 22 base62 chars ≈ 131 bits: capability URL for pings. */
export const newSlug = (): string => randomString(22);
export const newBadgeId = (): string => randomString(16);
/** API token shown once; only its SHA-256 is stored. */
export const newToken = (): string => `clt_${randomString(40)}`;

export const SLUG_RE = /^[0-9A-Za-z]{16,64}$/;

export async function sha256Hex(input: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string comparison (length leak only). */
export function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  const len = Math.max(ea.length, eb.length);
  for (let i = 0; i < len; i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

export function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
export function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
