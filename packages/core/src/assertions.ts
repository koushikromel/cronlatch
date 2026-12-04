// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from "zod";
import type { OutboundResult } from "./fetcher";

export const AssertionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("status"), in: z.array(z.number().int().min(100).max(599)).min(1).max(20) }),
  z.object({ type: z.literal("body_contains"), value: z.string().min(1).max(500) }),
  z.object({ type: z.literal("body_not_contains"), value: z.string().min(1).max(500) }),
  z.object({ type: z.literal("body_regex"), pattern: z.string().min(1).max(200).refine((p) => { try { new RegExp(p); return true; } catch { return false; } }, "invalid regular expression") }),
  z.object({ type: z.literal("json_path"), path: z.string().min(1).max(200), equals: z.union([z.string(), z.number(), z.boolean(), z.null()]) }),
  z.object({ type: z.literal("max_duration"), ms: z.number().int().min(1).max(300000) }),
]);
export type Assertion = z.infer<typeof AssertionSchema>;

/** Evaluate `a.b[0].c` style paths. */
export function jsonPath(value: unknown, path: string): { found: boolean; value?: unknown } {
  const tokens = path.replace(/^\$\.?/, "").match(/[^.[\]]+|\[\d+\]/g) ?? [];
  let cur: unknown = value;
  for (const t of tokens) {
    if (cur === null || cur === undefined) return { found: false };
    const idx = /^\[(\d+)\]$/.exec(t);
    if (idx) {
      if (!Array.isArray(cur)) return { found: false };
      cur = cur[Number(idx[1])];
    } else if (typeof cur === "object") {
      if (!Object.prototype.hasOwnProperty.call(cur, t)) return { found: false };
      cur = (cur as Record<string, unknown>)[t];
    } else return { found: false };
  }
  return cur === undefined ? { found: false } : { found: true, value: cur };
}

const REGEX_INPUT_LIMIT = 64 * 1024;

export function evaluate(result: OutboundResult, assertions: Assertion[]): { ok: boolean; failures: string[] } {
  const failures: string[] = [];
  if (!result.ok || result.status === null) return { ok: false, failures: [result.error ?? "no response"] };
  const hasStatus = assertions.some((a) => a.type === "status");
  if (!hasStatus && (result.status < 200 || result.status >= 300)) failures.push(`expected a 2xx status, got ${result.status}`);
  let parsed: { ok: boolean; value?: unknown } | null = null;
  for (const a of assertions) {
    switch (a.type) {
      case "status":
        if (!a.in.includes(result.status)) failures.push(`expected status in [${a.in.join(", ")}], got ${result.status}`);
        break;
      case "body_contains":
        if (!result.body.includes(a.value)) failures.push(`body does not contain ${JSON.stringify(a.value)}`);
        break;
      case "body_not_contains":
        if (result.body.includes(a.value)) failures.push(`body contains ${JSON.stringify(a.value)}`);
        break;
      case "body_regex":
        if (!new RegExp(a.pattern).test(result.body.slice(0, REGEX_INPUT_LIMIT))) failures.push(`body does not match /${a.pattern}/`);
        break;
      case "json_path": {
        if (!parsed) {
          try { parsed = { ok: true, value: JSON.parse(result.body) }; } catch { parsed = { ok: false }; }
        }
        if (!parsed.ok) { failures.push("response is not valid JSON"); break; }
        const r = jsonPath(parsed.value, a.path);
        if (!r.found) failures.push(`JSON path ${a.path} not found`);
        else if (r.value !== a.equals) failures.push(`JSON path ${a.path} is ${JSON.stringify(r.value)}, expected ${JSON.stringify(a.equals)}`);
        break;
      }
      case "max_duration":
        if (result.durationMs > a.ms) failures.push(`took ${result.durationMs} ms, limit ${a.ms} ms`);
        break;
    }
  }
  return { ok: failures.length === 0, failures };
}
