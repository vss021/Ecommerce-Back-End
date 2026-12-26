import { Router } from "express";
import { z } from "zod";
import { authenticate, optionalAuth, authorize } from "../middlewares/auth.js";

/** Every route registered through `module()` is recorded here and used to build the OpenAPI document. */
export const registry = [];

/**
 * Creates a module router mounted at `prefix`.
 * Usage: const m = module("/api/v1/cart", "Cart"); m.get("/", { auth: true }, handler)
 *
 * opts: { summary, auth: true|"optional", roles: ["admin"], body, query, params, middleware: [] }
 * Validated input is available as req.valid.{body,query,params}.
 */
export function module(prefix, tag) {
  const router = Router();
  const api = { router, prefix, tag };
  for (const method of ["get", "post", "put", "patch", "delete"]) {
    api[method] = (path, opts, handler) => {
      const chain = [];
      if (opts.auth === "optional") chain.push(optionalAuth);
      else if (opts.auth || opts.roles) chain.push(authenticate);
      if (opts.roles) chain.push(authorize(...opts.roles));
      if (opts.middleware) chain.push(...opts.middleware);
      chain.push(validate(opts));
      router[method](path, ...chain, handler);
      registry.push({ method, path: prefix + (path === "/" ? "" : path), tag, ...opts });
      return api;
    };
  }
  return api;
}

function validate({ body, query, params }) {
  return (req, _res, next) => {
    req.valid = {
      body: body ? body.parse(req.body ?? {}) : req.body,
      query: query ? query.parse(req.query ?? {}) : req.query,
      params: params ? params.parse(req.params ?? {}) : req.params,
    };
    next();
  };
}

// ---------- OpenAPI 3.1 generation ----------
const toJson = (schema, io) => {
  try {
    return z.toJSONSchema(schema, { io, unrepresentable: "any" });
  } catch {
    return { type: "object" };
  }
};

export function buildOpenApi({ title, version, serverUrl }) {
  const paths = {};
  for (const r of registry) {
    const oaPath = r.path.replace(/:(\w+)/g, "{$1}");
    const pathParams = [...r.path.matchAll(/:(\w+)/g)].map((m) => ({
      name: m[1],
      in: "path",
      required: true,
      schema: { type: "string" },
    }));
    const queryParams = [];
    if (r.query) {
      const js = toJson(r.query, "input");
      for (const [name, s] of Object.entries(js.properties || {})) {
        queryParams.push({ name, in: "query", required: (js.required || []).includes(name), schema: s });
      }
    }
    paths[oaPath] ??= {};
    paths[oaPath][r.method] = {
      tags: [r.tag],
      summary: r.summary || "",
      ...(r.roles && { description: `Roles: ${r.roles.join(", ")}` }),
      ...((r.auth || r.roles) && r.auth !== "optional" && { security: [{ cookieAuth: [] }, { bearerAuth: [] }] }),
      parameters: [...pathParams, ...queryParams],
      ...(r.body && {
        requestBody: { required: true, content: { "application/json": { schema: toJson(r.body, "input") } } },
      }),
      responses: {
        200: { description: "OK — `{ success: true, data, meta? }`" },
        400: { description: "Bad request" },
        401: { description: "Not authenticated" },
        403: { description: "Forbidden" },
        422: { description: "Validation error — `{ success:false, error:{ code, message, details } }`" },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title,
      version,
      description:
        "All state-changing requests from a browser session must send the `X-CSRF-Token` header (get it from `GET /api/v1/auth/csrf`). Amounts are integers in paise.",
    },
    servers: [{ url: serverUrl }],
    components: {
      securitySchemes: {
        cookieAuth: { type: "apiKey", in: "cookie", name: "at" },
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      },
    },
    paths,
  };
}

// ---------- Reusable Zod pieces ----------
export const zId = z.string().regex(/^[a-f\d]{24}$/i, "Invalid id");
export const zPage = {
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
};
export const idParams = z.object({ id: zId });
export const zMoney = z.coerce.number().int().min(0).max(1_000_000_000); // paise
export const zImage = z.object({
  url: z.string().url().max(1000),
  publicId: z.string().max(300).optional(),
  alt: z.string().max(200).optional(),
});
