import { env } from "cloudflare:workers";
import { describe, it } from "vitest";
import { engineClient } from "../src/do";
import { conformanceCases } from "../src/testkit";

const ns = () => (env as unknown as { TENANT: DurableObjectNamespace }).TENANT;
describe("conformance kit against CronlatchDO", () => {
  for (const c of conformanceCases) it(c.name, () => c.run(engineClient(ns().get(ns().idFromName(`conf-${c.name}`)))));
});
