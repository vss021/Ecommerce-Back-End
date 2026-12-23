import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { env } from "../config/env.js";
import { ApiError } from "../lib/errors.js";
import { randomToken, safeEqual } from "../lib/util.js";

const limiter = (opts) =>
  rateLimit({
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skip: () => env.RATE_LIMIT_DISABLED,
    handler: (_req, _res, next) => next(ApiError.tooMany("Too many requests, please slow down and try again later")),
    ...opts,
  });

export const globalLimiter = limiter({ windowMs: 60_000, limit: 600 });
export const authLimiter = limiter({ windowMs: 15 * 60_000, limit: 20 });
/** Per IP + target email, protects OTP / reset mail endpoints from mail-bombing. */
export const mailLimiter = limiter({
  windowMs: 60 * 60_000,
  limit: 5,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${String(req.body?.email || "").toLowerCase()}`,
});
export const otpVerifyLimiter = limiter({ windowMs: 15 * 60_000, limit: 15 });
export const writeLimiter = limiter({ windowMs: 60_000, limit: 60 });

/** Removes keys starting with "$" or containing "." from bodies (defence in depth against operator injection). */
export function stripDollarKeys(req, _res, next) {
  const clean = (v) => {
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === "object") {
      for (const k of Object.keys(v)) {
        if (k.startsWith("$") || k.includes(".")) delete v[k];
        else v[k] = clean(v[k]);
      }
    }
    return v;
  };
  if (req.body) clean(req.body);
  next();
}

// ---------- CSRF: double-submit token ----------
export const CSRF_COOKIE = "csrf";
const csrfCookieOpts = () => ({
  httpOnly: true,
  secure: env.cookieSecure,
  sameSite: env.COOKIE_SAMESITE,
  domain: env.COOKIE_DOMAIN,
  path: "/",
  maxAge: 7 * 24 * 3600_000,
});

export function issueCsrf(req, res) {
  let token = req.cookies?.[CSRF_COOKIE];
  if (!token || token.length < 20) token = randomToken(24);
  res.cookie(CSRF_COOKIE, token, csrfCookieOpts());
  return token;
}

/**
 * Required for unsafe methods whenever the request carries session cookies.
 * Pure Bearer-token clients (mobile apps, server-to-server) are not exposed to CSRF and are exempt.
 */
export function csrfProtection(req, _res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  if (req.path.startsWith("/api/v1/payments/webhooks")) return next();
  const usesCookies = Boolean(req.cookies?.at || req.cookies?.rt);
  if (!usesCookies) return next();
  const header = req.get("x-csrf-token");
  if (!header || !safeEqual(header, req.cookies?.[CSRF_COOKIE])) {
    return next(ApiError.forbidden("Invalid or missing CSRF token", { code: "CSRF_INVALID" }));
  }
  next();
}
