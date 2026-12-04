import { DurableObject } from "cloudflare:workers";
import { CronlatchDO } from "../src/do";
export class Tenant extends CronlatchDO {}
export class Scratch extends DurableObject {
  async noop() { return 1; }
}
export default { fetch() { return new Response("test worker"); } };
