// SPDX-License-Identifier: AGPL-3.0-or-later
/** Test helpers shared by cronlatch and hosts that build on it. */
import type { FetchFn } from "../fetcher";
import type { AlarmStore, EngineDeps } from "../engine/engine";
import { Engine } from "../engine/engine";
import { SecretBox } from "../secretbox";
import type { EmailMessage, EmailSender } from "../email";

export interface RecordedRequest { url: string; method: string; headers: Record<string, string>; body: string }
export type FakeHandler = (req: RecordedRequest) => Response | Promise<Response> | { throws: string } | { hang: true };

export function fakeFetch(handler: FakeHandler = () => new Response("ok")): FetchFn & { calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  const fn = (async (input: Request | string, init?: RequestInit) => {
    const req = typeof input === "string" ? new Request(input, init) : input;
    const rec: RecordedRequest = {
      url: req.url, method: req.method, headers: Object.fromEntries(req.headers.entries()),
      body: init?.body ? String(init.body) : req.body ? await req.text() : "",
    };
    calls.push(rec);
    const out = await handler(rec);
    if (out instanceof Response) return out;
    if ("throws" in out) throw new Error(out.throws);
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }) as FetchFn & { calls: RecordedRequest[] };
  fn.calls = calls;
  return fn;
}

export function memoryAlarms(): AlarmStore & { value: number | null; sets: number } {
  const a = {
    value: null as number | null,
    sets: 0,
    async getAlarm() { return a.value; },
    async setAlarm(t: number) { a.value = t; a.sets++; },
  };
  return a;
}

/** Wraps SqlStorage and sums rows written/read across every statement. */
export function countingSql(sql: SqlStorage): SqlStorage & { written(): number; read(): number; reset(): void } {
  let cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  let base = { w: 0, r: 0 };
  const proxy = new Proxy(sql, {
    get(target, prop, receiver) {
      if (prop === "exec") {
        return (q: string, ...b: SqlStorageValue[]) => {
          const c = target.exec(q, ...b);
          cursors.push(c);
          return c;
        };
      }
      if (prop === "written") return () => base.w + cursors.reduce((s, c) => s + c.rowsWritten, 0);
      if (prop === "read") return () => base.r + cursors.reduce((s, c) => s + c.rowsRead, 0);
      if (prop === "reset") return () => { cursors = []; base = { w: 0, r: 0 }; };
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return proxy as SqlStorage & { written(): number; read(): number; reset(): void };
}

export function memoryEmail(): EmailSender & { sent: EmailMessage[] } {
  const sent: EmailMessage[] = [];
  return { name: "memory", sent, async send(m) { sent.push(m); } };
}

export interface TestEngine {
  engine: Engine;
  fetch: ReturnType<typeof fakeFetch>;
  alarms: ReturnType<typeof memoryAlarms>;
  sql: ReturnType<typeof countingSql>;
  email: ReturnType<typeof memoryEmail>;
  clock: { now: number; advance(ms: number): number; set(t: number): void };
}

/** Builds an Engine over a real SqlStorage (inside a Durable Object) with fakes for everything else. */
export function createTestEngine(sql: SqlStorage, opts: { handler?: FakeHandler; start?: number; deps?: Partial<EngineDeps> } = {}): TestEngine {
  const clock = {
    now: opts.start ?? Date.UTC(2026, 11, 4, 12, 0, 0),
    advance(ms: number) { clock.now += ms; return clock.now; },
    set(t: number) { clock.now = t; },
  };
  const f = fakeFetch(opts.handler);
  const alarms = memoryAlarms();
  const counting = countingSql(sql);
  const email = memoryEmail();
  const engine = new Engine({
    sql: counting, alarms, secretBox: new SecretBox("test-encryption-key-0123456789"), fetch: f, email,
    guard: { allowPrivate: false }, clock: () => clock.now, publicUrl: "https://cron.example.com", maxSubrequestsPerTick: 40,
    ...opts.deps,
  });
  return { engine, fetch: f, alarms, sql: counting, email, clock };
}
export { conformanceCases, type ConformanceCase } from "./conformance";
