// SPDX-License-Identifier: AGPL-3.0-or-later
import { b64encode, timingSafeEqual, type EngineClient } from "@cronlatch/core";

export type ServerScope = "read" | "write" | "admin";
export interface Principal { kind: "admin" | "session" | "token"; id: string; scopes: ServerScope[] }

export const SESSION_COOKIE = "cl_session";
export const SESSION_TTL_MS = 30 * 86_400_000;

const enc = new TextEncoder();
const b64url = (b: Uint8Array) => b64encode(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function hmac(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg))));
}

/** Stateless session: `v1.<expiresAtMs>.<hmac>`. Rotating the secret signs everyone out. */
export async function createSession(secret: string, now = Date.now()): Promise<{ value: string; expiresAt: number }> {
  const exp = now + SESSION_TTL_MS;
  return { value: `v1.${exp}.${await hmac(secret, `session:${exp}`)}`, expiresAt: exp };
}

export async function verifySession(secret: string, value: string | undefined, now = Date.now()): Promise<boolean> {
  if (!value) return false;
  const m = /^v1\.(\d{10,16})\.([A-Za-z0-9_-]{20,})$/.exec(value);
  if (!m) return false;
  if (Number(m[1]) < now) return false;
  return timingSafeEqual(m[2]!, await hmac(secret, `session:${m[1]}`));
}

/**
 * Self-host authentication: the ADMIN_TOKEN (full access), a dashboard session cookie
 * (full access, CSRF-checked) or an API token created in the dashboard (scoped).
 */
export async function authenticateSelfHost(
  req: Request,
  cookie: string | undefined,
  engine: EngineClient,
  cfg: { adminToken: string; sessionSecret: string },
): Promise<Principal | null> {
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    const token = auth.slice(7).trim();
    if (cfg.adminToken && timingSafeEqual(token, cfg.adminToken)) return { kind: "admin", id: "admin", scopes: ["read", "write", "admin"] };
    if (token.startsWith("clt_")) {
      const r = await engine.verifyToken(token);
      if (r.ok && r.data) return { kind: "token", id: r.data.id, scopes: r.data.scopes };
    }
    return null;
  }
  if (await verifySession(cfg.sessionSecret, cookie)) return { kind: "session", id: "session", scopes: ["read", "write", "admin"] };
  return null;
}

/** Cookie-authenticated writes must come from our own origin. */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  const url = new URL(req.url);
  if (origin) return origin === url.origin;
  const site = req.headers.get("sec-fetch-site");
  return site === "same-origin";
}

/** Default session key is derived from the admin token: rotating the token signs out all sessions. */
export async function deriveSessionSecret(adminToken: string): Promise<string> {
  return hmac(adminToken, "cronlatch-session-key-v1");
}
