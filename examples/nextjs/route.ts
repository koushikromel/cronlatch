// SPDX-License-Identifier: MIT
// app/api/cron/sync/route.ts. Create a "job" monitor in cronlatch that POSTs to /api/cron/sync.
// Set CRONLATCH_SIGNING_SECRET to the whsec_… value from cronlatch Settings → Request signing.
import { verifyRequest } from "cronlatch";

export async function POST(request: Request) {
  if (!(await verifyRequest(request, process.env.CRONLATCH_SIGNING_SECRET!))) {
    return new Response("invalid signature", { status: 401 });
  }
  const runId = request.headers.get("x-cronlatch-run-id"); // same value on every retry of a run
  // await syncOnce(runId);  // make it idempotent on runId
  return Response.json({ ok: true, runId });
}
