// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Context } from "hono";

const STATUS: Record<string, number> = { invalid: 400, not_found: 404, limit: 403, forbidden: 403, conflict: 409, unavailable: 503, unauthorized: 401, rate_limited: 429, internal: 500 };
const TITLES: Record<number, string> = { 400: "Invalid request", 401: "Unauthorized", 403: "Forbidden", 404: "Not found", 409: "Conflict", 413: "Payload too large", 429: "Too many requests", 500: "Internal error", 503: "Unavailable" };

/** RFC 9457 problem details. */
export function problem(c: Context, code: string, detail: string, extra: Record<string, unknown> = {}, statusOverride?: number) {
  const status = statusOverride ?? STATUS[code] ?? 400;
  return c.body(JSON.stringify({ type: "about:blank", title: TITLES[status] ?? "Error", status, code: code === "limit" ? "limit_exceeded" : code, detail, ...extra }), status as 400, {
    "content-type": "application/problem+json",
  });
}
