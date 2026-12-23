export class ApiError extends Error {
  constructor(status, message, { code, details } = {}) {
    super(message);
    this.status = status;
    this.code = code || defaultCode(status);
    this.details = details;
    this.expose = true;
  }
  static badRequest(msg = "Bad request", opts) { return new ApiError(400, msg, opts); }
  static unauthorized(msg = "Authentication required", opts) { return new ApiError(401, msg, opts); }
  static forbidden(msg = "You do not have permission to do this", opts) { return new ApiError(403, msg, opts); }
  static notFound(msg = "Not found", opts) { return new ApiError(404, msg, opts); }
  static conflict(msg = "Conflict", opts) { return new ApiError(409, msg, opts); }
  static unprocessable(msg = "Validation failed", opts) { return new ApiError(422, msg, opts); }
  static tooMany(msg = "Too many requests", opts) { return new ApiError(429, msg, opts); }
}

function defaultCode(status) {
  return (
    {
      400: "BAD_REQUEST",
      401: "UNAUTHENTICATED",
      403: "FORBIDDEN",
      404: "NOT_FOUND",
      409: "CONFLICT",
      422: "VALIDATION_ERROR",
      429: "RATE_LIMITED",
    }[status] || "INTERNAL_ERROR"
  );
}
