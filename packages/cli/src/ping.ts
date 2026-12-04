// SPDX-License-Identifier: MIT

export type Signal = "success" | "start" | "fail" | number;

export interface PingOptions {
  /** Text stored with the event. Up to 10 KB is sent; the server keeps the last 2 KB. */
  body?: string;
  /** Per-attempt timeout (default 10 s). */
  timeoutMs?: number;
  /** Extra attempts on network errors or 5xx (default 2). */
  retries?: number;
  fetch?: typeof fetch;
}

const MAX_BODY = 10 * 1024;

/** Build the URL for a signal: `/ping/<key>`, `/start`, `/fail` or `/<exit code>`. */
export function signalUrl(pingUrl: string, signal: Signal = "success"): string {
  const base = pingUrl.replace(/\/+$/, "").replace(/\/(start|fail|\d{1,3})$/, "");
  if (signal === "success") return base;
  if (signal === "start" || signal === "fail") return `${base}/${signal}`;
  if (!Number.isInteger(signal) || signal < 0 || signal > 255) throw new RangeError("exit code must be an integer 0-255");
  return `${base}/${signal}`;
}

function truncate(s: string): string {
  const b = new TextEncoder().encode(s);
  if (b.length <= MAX_BODY) return s;
  // keep the end: the last lines of output are the useful part
  return "…" + new TextDecoder().decode(b.slice(b.length - MAX_BODY + 4)).replace(/^\uFFFD+/, "");
}

/**
 * Send a ping. Never throws: monitoring must not break the job. Resolves true when the
 * server accepted the ping.
 */
export async function ping(pingUrl: string, signal: Signal = "success", opts: PingOptions = {}): Promise<boolean> {
  const f = opts.fetch ?? fetch;
  const url = signalUrl(pingUrl, signal);
  const attempts = 1 + (opts.retries ?? 2);
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await f(url, {
        method: opts.body === undefined ? "GET" : "POST",
        body: opts.body === undefined ? undefined : truncate(opts.body),
        headers: opts.body === undefined ? undefined : { "content-type": "text/plain; charset=utf-8" },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
      if (res.ok) return true;
      if (res.status < 500 && res.status !== 429) return false;
    } catch { /* network error: retry */ }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 500 * 2 ** i));
  }
  return false;
}

/**
 * Wrap a unit of work: sends `/start`, runs `fn`, then success, or fail with the error
 * message. The original result or error is passed through unchanged.
 */
export async function monitor<T>(pingUrl: string, fn: () => T | Promise<T>, opts: PingOptions = {}): Promise<T> {
  await ping(pingUrl, "start", opts);
  try {
    const out = await fn();
    await ping(pingUrl, "success", opts);
    return out;
  } catch (err) {
    const msg = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ""}` : String(err);
    await ping(pingUrl, "fail", { ...opts, body: msg });
    throw err;
  }
}
