// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Problem } from "./types";

export class ApiError extends Error {
  constructor(readonly status: number, readonly problem: Problem) {
    super(problem.detail || problem.title);
  }
  get code() { return this.problem.code; }
  /** Field path → message, from validation errors. */
  fieldErrors(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const i of this.problem.issues ?? []) if (i.path && !out[i.path]) out[i.path] = i.message;
    return out;
  }
}

type Listener = () => void;
const unauthorized = new Set<Listener>();
/** Called when any request comes back 401 (session expired). */
export function onUnauthorized(fn: Listener) { unauthorized.add(fn); return () => unauthorized.delete(fn); }

export async function request<T>(method: string, path: string, body?: unknown, init: { raw?: boolean; base?: string } = {}): Promise<T> {
  const url = (init.base ?? "/api/v1") + path;
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const p = (data && typeof data === "object" ? data : {}) as Partial<Problem>;
    const problem: Problem = { type: p.type ?? "about:blank", title: p.title ?? res.statusText, status: res.status, code: p.code ?? "error", detail: p.detail ?? (text.slice(0, 200) || `HTTP ${res.status}`), issues: p.issues };
    if (res.status === 401 && path !== "/auth/login") unauthorized.forEach((f) => f());
    throw new ApiError(res.status, problem);
  }
  return data as T;
}

export const api = {
  get: <T>(p: string) => request<T>("GET", p),
  post: <T>(p: string, b?: unknown) => request<T>("POST", p, b ?? {}),
  patch: <T>(p: string, b: unknown) => request<T>("PATCH", p, b),
  del: <T>(p: string) => request<T>("DELETE", p),
  login: (token: string) => request<{ ok: true; expiresAt: number }>("POST", "/auth/login", { token }, { base: "" }),
  logout: () => request<{ ok: true }>("POST", "/auth/logout", {}, { base: "" }),
};

export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : "";
}
