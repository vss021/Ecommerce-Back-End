import mongoose from "mongoose";
import { ZodError } from "zod";
import { env } from "../config/env.js";
import { ApiError } from "../lib/errors.js";

export function notFound(req, _res, next) {
  next(ApiError.notFound(`Route ${req.method} ${req.originalUrl} not found`, { code: "ROUTE_NOT_FOUND" }));
}

export function errorHandler(err, req, res, _next) {
  let error = err;

  if (err instanceof ZodError) {
    error = ApiError.unprocessable("Validation failed", {
      details: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  } else if (err instanceof mongoose.Error.ValidationError) {
    error = ApiError.unprocessable("Validation failed", {
      details: Object.values(err.errors).map((e) => ({ path: e.path, message: e.message })),
    });
  } else if (err instanceof mongoose.Error.CastError) {
    error = ApiError.badRequest(`Invalid ${err.path}`);
  } else if (err?.code === 11000) {
    const field = Object.keys(err.keyValue || err.keyPattern || {})[0] || "value";
    error = ApiError.conflict(`${field} already exists`, { code: "DUPLICATE", details: [{ path: field }] });
  } else if (err?.type === "entity.too.large") {
    error = new ApiError(413, "Request body too large", { code: "PAYLOAD_TOO_LARGE" });
  } else if (err?.type === "entity.parse.failed") {
    error = ApiError.badRequest("Malformed JSON body");
  } else if (!(err instanceof ApiError)) {
    error = new ApiError(err?.status || 500, env.isProd ? "Something went wrong" : err?.message || "Server error");
    error.expose = false;
  }

  if (error.status >= 500) req.log?.error({ err }, "Unhandled error");

  res.status(error.status).json({
    success: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.details && { details: error.details }),
      ...(!env.isProd && error.status >= 500 && { stack: err?.stack }),
    },
    requestId: req.id,
  });
}
