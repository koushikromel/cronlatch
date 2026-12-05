// SPDX-License-Identifier: MIT
// npm i cronlatch · cf workers secrets update CRONLATCH_SIGNING_SECRET --worker <name>
import { verifyRequest } from "cronlatch";

interface Env { CRONLATCH_SIGNING_SECRET: string }

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname !== "/tasks/cleanup" || request.method !== "POST") return new Response("not found", { status: 404 });
    if (!(await verifyRequest(request, env.CRONLATCH_SIGNING_SECRET))) return new Response("invalid signature", { status: 401 });
    // await cleanup();
    return Response.json({ ok: true });
  },
} satisfies ExportedHandler<Env>;
