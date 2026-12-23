import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { ApiError } from "../lib/errors.js";
import { User } from "../models/index.js";

function readToken(req) {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7);
  return req.cookies?.at;
}

async function resolveUser(req) {
  const token = readToken(req);
  if (!token) return null;
  let payload;
  try {
    payload = jwt.verify(token, env.accessSecret, { algorithms: ["HS256"] });
  } catch (err) {
    throw ApiError.unauthorized(err.name === "TokenExpiredError" ? "Session expired" : "Invalid session", {
      code: err.name === "TokenExpiredError" ? "TOKEN_EXPIRED" : "INVALID_TOKEN",
    });
  }
  const user = await User.findById(payload.sub).select("+tokenVersion").lean();
  if (!user || user.status === "deleted") throw ApiError.unauthorized("Account not found", { code: "INVALID_TOKEN" });
  if (user.tokenVersion !== payload.tv) throw ApiError.unauthorized("Session revoked", { code: "INVALID_TOKEN" });
  if (user.status === "banned") throw ApiError.forbidden("This account has been suspended", { code: "ACCOUNT_BANNED" });
  return user;
}

export async function authenticate(req, _res, next) {
  const user = await resolveUser(req);
  if (!user) throw ApiError.unauthorized();
  req.user = user;
  next();
}

export async function optionalAuth(req, _res, next) {
  try {
    req.user = await resolveUser(req);
  } catch {
    req.user = null;
  }
  next();
}

/** Role-based access. Admins pass every role check. */
export const authorize =
  (...roles) =>
  (req, _res, next) => {
    if (!req.user) throw ApiError.unauthorized();
    if (req.user.role === "admin" || roles.includes(req.user.role)) return next();
    throw ApiError.forbidden();
  };
