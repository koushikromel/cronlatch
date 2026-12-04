// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from "zod";

export interface RouteDoc {
  method: "get" | "post" | "patch" | "put" | "delete";
  path: string; // OpenAPI style: /monitors/{id}
  summary: string;
  tag: string;
  scope: "public" | "read" | "write" | "admin";
  body?: z.ZodType;
  query?: Record<string, { type: "string" | "integer" | "boolean"; description: string }>;
}

export function buildOpenApi(routes: RouteDoc[], version: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of routes) {
    const params = [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } }));
    const query = Object.entries(r.query ?? {}).map(([name, q]) => ({ name, in: "query", required: false, description: q.description, schema: { type: q.type } }));
    const op: Record<string, unknown> = {
      summary: r.summary,
      tags: [r.tag],
      parameters: [...params, ...query],
      responses: {
        "200": { description: "Success", content: { "application/json": { schema: { type: "object" } } } },
        "400": { $ref: "#/components/responses/Problem" },
        "401": { $ref: "#/components/responses/Problem" },
        "404": { $ref: "#/components/responses/Problem" },
      },
    };
    if (r.scope !== "public") op.security = [{ bearer: [] }, { session: [] }];
    if (r.scope !== "public") op["x-required-scope"] = r.scope;
    if (r.body) op.requestBody = { required: true, content: { "application/json": { schema: z.toJSONSchema(r.body, { io: "input", unrepresentable: "any" }) } } };
    (paths[r.path] ??= {})[r.method] = op;
  }
  return {
    openapi: "3.1.0",
    info: { title: "cronlatch API", version, description: "Schedule HTTP jobs and monitor heartbeats. All endpoints live under /api/v1.", license: { name: "AGPL-3.0-or-later" } },
    servers: [{ url: "/api/v1" }],
    paths,
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "ADMIN_TOKEN or an API token (clt_...)" },
        session: { type: "apiKey", in: "cookie", name: "cl_session" },
      },
      responses: {
        Problem: { description: "RFC 9457 problem details", content: { "application/problem+json": { schema: { type: "object", properties: { status: { type: "integer" }, code: { type: "string" }, detail: { type: "string" } } } } } },
      },
    },
  };
}
