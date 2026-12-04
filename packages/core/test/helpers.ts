import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { createTestEngine, type FakeHandler, type TestEngine } from "../src/testkit";
import type { EngineDeps } from "../src/engine/engine";

let n = 0;
/** Run `fn` with a fresh Engine on a fresh SQLite Durable Object. */
export async function withEngine<T>(fn: (t: TestEngine) => Promise<T> | T, opts: { handler?: FakeHandler; start?: number; deps?: Partial<EngineDeps> } = {}): Promise<T> {
  const stub = (env as unknown as { SCRATCH: DurableObjectNamespace }).SCRATCH.get(
    (env as unknown as { SCRATCH: DurableObjectNamespace }).SCRATCH.idFromName(`t${++n}-${Math.random()}`),
  );
  return runInDurableObject(stub, async (_inst, state) => fn(createTestEngine(state.storage.sql, opts)));
}

export const MIN = 60_000;
export const HOUR = 3_600_000;
