// SPDX-License-Identifier: AGPL-3.0-or-later
import { checkUrl, type GuardOptions } from "./guard";

export type FetchFn = (input: Request | string, init?: RequestInit) => Promise<Response>;

export interface OutboundRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | undefined;
  timeoutMs: number;
}

export interface OutboundResult {
  ok: boolean; // transport-level success (got an HTTP response)
  status: number | null;
  durationMs: number;
  body: string; // first `maxBytes` of the body (decoded as UTF-8)
  error: string | null;
  finalUrl: string;
  subrequests: number;
}

export interface FetchOptions {
  fetch: FetchFn;
  guard: GuardOptions;
  maxRedirects?: number;
  maxBytes?: number;
  now?: () => number;
  userAgent?: string;
}

export const USER_AGENT = "cronlatch/0.1 (+https://github.com/koushikromel/cronlatch)";

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const buf = new Uint8Array(Math.min(total, maxBytes));
  let off = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, buf.length - off);
    buf.set(c.subarray(0, take), off);
    off += take;
    if (off >= buf.length) break;
  }
  return new TextDecoder().decode(buf);
}

/** fetch with target guard on every hop, manual redirects, timeout and a response size cap. */
export async function guardedFetch(req: OutboundRequest, opts: FetchOptions): Promise<OutboundResult> {
  const now = opts.now ?? Date.now;
  const maxRedirects = opts.maxRedirects ?? 3;
  const maxBytes = opts.maxBytes ?? 256 * 1024;
  const started = now();
  let url = req.url;
  let method = req.method.toUpperCase();
  let body = req.body;
  let subrequests = 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs);
  const fail = (error: string, status: number | null = null): OutboundResult => ({
    ok: false, status, durationMs: now() - started, body: "", error, finalUrl: url, subrequests,
  });
  try {
    for (let hop = 0; ; hop++) {
      const g = checkUrl(url, opts.guard);
      if (!g.ok) return fail(`blocked target: ${g.reason}`);
      const headers = new Headers(req.headers);
      if (!headers.has("user-agent")) headers.set("user-agent", opts.userAgent ?? USER_AGENT);
      subrequests++;
      let res: Response;
      try {
        res = await opts.fetch(g.url.toString(), {
          method,
          headers,
          body: method === "GET" || method === "HEAD" ? undefined : body,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        if (controller.signal.aborted) return fail(`timed out after ${req.timeoutMs} ms`);
        return fail(`request failed: ${(err as Error).message}`);
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        res.body?.cancel().catch(() => {});
        if (hop >= maxRedirects) return fail(`too many redirects (max ${maxRedirects})`, res.status);
        url = new URL(res.headers.get("location")!, g.url).toString();
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
        }
        continue;
      }
      let text = "";
      try {
        text = method === "HEAD" ? "" : await readCapped(res, maxBytes);
      } catch (err) {
        if (controller.signal.aborted) return fail(`timed out after ${req.timeoutMs} ms`, res.status);
        return fail(`reading response failed: ${(err as Error).message}`, res.status);
      }
      return { ok: true, status: res.status, durationMs: now() - started, body: text, error: null, finalUrl: url, subrequests };
    }
  } finally {
    clearTimeout(timer);
  }
}
