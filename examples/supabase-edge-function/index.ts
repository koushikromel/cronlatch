// SPDX-License-Identifier: MIT
// supabase/functions/nightly/index.ts
// supabase secrets set CRONLATCH_SIGNING_SECRET=whsec_…
// Deploy with --no-verify-jwt: cronlatch authenticates with its signature instead of a Supabase JWT.
import { verifyRequest } from "npm:cronlatch@0.1";

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  if (!(await verifyRequest(req, Deno.env.get("CRONLATCH_SIGNING_SECRET")!))) return new Response("invalid signature", { status: 401 });
  // await doWork();
  return Response.json({ ok: true });
});
