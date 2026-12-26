import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { ApiError } from "../lib/errors.js";
import { randomToken, sha256 } from "../lib/util.js";
import { Session, User, LoginHistory } from "../models/index.js";
import { mail, templates } from "./email.js";

const REFRESH_PATH = "/api/v1/auth";

const baseCookie = () => ({
  httpOnly: true,
  secure: env.cookieSecure,
  sameSite: env.COOKIE_SAMESITE,
  domain: env.COOKIE_DOMAIN,
});

export function signAccessToken(user) {
  return jwt.sign({ sub: String(user._id), role: user.role, tv: user.tokenVersion ?? 0 }, env.accessSecret, {
    expiresIn: `${env.ACCESS_TOKEN_TTL_MIN}m`,
    algorithm: "HS256",
  });
}

function setCookies(res, accessToken, refreshToken) {
  res.cookie("at", accessToken, { ...baseCookie(), path: "/", maxAge: env.ACCESS_TOKEN_TTL_MIN * 60_000 });
  res.cookie("rt", refreshToken, { ...baseCookie(), path: REFRESH_PATH, maxAge: env.REFRESH_TOKEN_TTL_DAYS * 86400_000 });
}

export function clearAuthCookies(res) {
  res.clearCookie("at", { ...baseCookie(), path: "/" });
  res.clearCookie("rt", { ...baseCookie(), path: REFRESH_PATH });
}

/** Creates a new session (refresh token) + access token and sets both cookies. */
export async function startSession(req, res, user, { family } = {}) {
  const fresh = await User.findById(user._id).select("+tokenVersion").lean();
  const refreshToken = randomToken(48);
  await Session.create({
    user: user._id,
    tokenHash: sha256(refreshToken),
    family: family || randomToken(12),
    expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86400_000),
    ip: req.ip,
    userAgent: req.get("user-agent")?.slice(0, 300),
    lastUsedAt: new Date(),
  });
  const accessToken = signAccessToken(fresh);
  setCookies(res, accessToken, refreshToken);
  return { accessToken, refreshToken };
}

/** Refresh-token rotation with reuse detection. */
export async function rotateSession(req, res) {
  const token = req.cookies?.rt || req.body?.refreshToken;
  if (!token) throw ApiError.unauthorized("No refresh token", { code: "NO_REFRESH_TOKEN" });
  const session = await Session.findOne({ tokenHash: sha256(token) });
  if (!session || session.expiresAt < new Date()) {
    clearAuthCookies(res);
    throw ApiError.unauthorized("Session expired, please sign in again", { code: "SESSION_EXPIRED" });
  }
  if (session.revokedAt) {
    // A rotated token was presented again: token theft. Kill the whole family.
    await Session.updateMany({ family: session.family, revokedAt: null }, { revokedAt: new Date() });
    clearAuthCookies(res);
    throw ApiError.unauthorized("Session revoked", { code: "SESSION_REVOKED" });
  }
  const user = await User.findById(session.user).select("+tokenVersion");
  if (!user || ["banned", "deleted"].includes(user.status)) {
    clearAuthCookies(res);
    throw ApiError.unauthorized("Account unavailable", { code: "SESSION_REVOKED" });
  }
  session.revokedAt = new Date();
  session.replacedAt = new Date();
  await session.save();
  const tokens = await startSession(req, res, user, { family: session.family });
  return { user, ...tokens };
}

export async function endSession(req, res) {
  const token = req.cookies?.rt || req.body?.refreshToken;
  if (token) await Session.updateOne({ tokenHash: sha256(token) }, { revokedAt: new Date() });
  clearAuthCookies(res);
}

/** Signs the user out everywhere: bumps tokenVersion (kills access tokens) and revokes refresh tokens. */
export async function revokeAllSessions(userId) {
  await User.updateOne({ _id: userId }, { $inc: { tokenVersion: 1 } });
  await Session.updateMany({ user: userId, revokedAt: null }, { revokedAt: new Date() });
}

export async function recordLogin(req, { user, email, success, reason, method = "password" }) {
  const ip = req.ip;
  const userAgent = req.get("user-agent")?.slice(0, 300);
  if (success && user) {
    const seen = await LoginHistory.exists({ user: user._id, success: true, userAgent });
    const hasHistory = await LoginHistory.exists({ user: user._id, success: true });
    if (!seen && hasHistory) mail(user.email, templates.newLogin({ ip, userAgent }));
  }
  await LoginHistory.create({ user: user?._id, email, success, reason, method, ip, userAgent });
}
