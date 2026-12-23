import bcrypt from "bcrypt";
import { z } from "zod";
import { env } from "../config/env.js";
import { ApiError } from "../lib/errors.js";
import { module, zId } from "../lib/router.js";
import { randomOtp, randomToken, send, sha256, safeEqual } from "../lib/util.js";
import { User, Otp, Session, Cart } from "../models/index.js";
import { mail, templates } from "../services/email.js";
import {
  startSession,
  rotateSession,
  endSession,
  revokeAllSessions,
  recordLogin,
  clearAuthCookies,
} from "../services/session.js";
import { authLimiter, mailLimiter, otpVerifyLimiter, issueCsrf } from "../middlewares/security.js";

const m = module("/api/v1/auth", "Auth");
export default m;

const zEmail = z.string().trim().toLowerCase().email().max(254);
export const zPassword = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(72, "Password must be at most 72 characters")
  .regex(/[A-Za-z]/, "Password must contain a letter")
  .regex(/\d/, "Password must contain a number");
const zPhone = z.string().trim().regex(/^\+?[0-9 ]{10,15}$/, "Enter a valid phone number");

const OTP_TTL_MIN = 10;
let _dummy;
const dummyHash = async () => (_dummy ??= await bcrypt.hash(randomToken(12), 12));
const MAX_OTP_ATTEMPTS = 5;

async function sendOtp(email) {
  const code = randomOtp(6);
  await Otp.deleteMany({ email, purpose: "verify_email" });
  await Otp.create({
    email,
    purpose: "verify_email",
    codeHash: await bcrypt.hash(code, 10),
    expiresAt: new Date(Date.now() + OTP_TTL_MIN * 60_000),
  });
  mail(email, templates.otp(code));
}

/** Merges a guest cart (sent by the SPA from localStorage) into the user's cart after login. */
async function mergeGuestCart(userId, guestItems) {
  if (!guestItems?.length) return;
  const cart = (await Cart.findOne({ user: userId })) || new Cart({ user: userId, items: [] });
  for (const g of guestItems.slice(0, 50)) {
    const existing = cart.items.find((i) => String(i.product) === g.product && String(i.variant) === g.variant);
    if (existing) existing.qty = Math.min(10, Math.max(existing.qty, g.qty));
    else cart.items.push({ product: g.product, variant: g.variant, qty: Math.min(10, g.qty) });
  }
  await cart.save();
}
const zGuestCart = z
  .array(z.object({ product: zId, variant: zId, qty: z.coerce.number().int().min(1).max(10) }))
  .max(50)
  .optional();

const publicUser = (u) => {
  const o = typeof u.toJSON === "function" ? u.toJSON() : { ...u };
  delete o.password;
  delete o.tokenVersion;
  delete o.failedLoginAttempts;
  delete o.lockUntil;
  delete o.resetPasswordToken;
  delete o.resetPasswordExpires;
  return o;
};

// ---------------------------------------------------------------------------
m.get("/csrf", { summary: "Get a CSRF token (send it back as X-CSRF-Token on writes)" }, (req, res) => {
  send(res, { csrfToken: issueCsrf(req, res) });
});

m.post(
  "/signup",
  {
    summary: "Register; sends an email OTP",
    middleware: [authLimiter],
    body: z.object({ fullName: z.string().trim().min(2).max(100), email: zEmail, phone: zPhone, password: zPassword, marketingOptIn: z.boolean().optional() }),
  },
  async (req, res) => {
    const { fullName, email, phone, password, marketingOptIn } = req.valid.body;
    const existing = await User.findOne({ email }).select("+password");
    if (existing && existing.status !== "pending") {
      throw ApiError.conflict("An account with this email already exists. Try signing in.", { code: "EMAIL_TAKEN" });
    }
    const user = existing || new User({ email });
    Object.assign(user, { fullName, phone, password, marketingOptIn: Boolean(marketingOptIn), status: "pending" });
    await user.save();
    await sendOtp(email);
    send(res, { email, otpSent: true }, { status: 201, message: "We sent a 6-digit code to your email" });
  }
);

m.post(
  "/otp/send",
  { summary: "Resend email verification OTP", middleware: [mailLimiter], body: z.object({ email: zEmail }) },
  async (req, res) => {
    const { email } = req.valid.body;
    const user = await User.findOne({ email, status: "pending" }).lean();
    if (user) await sendOtp(email);
    // Same response either way -> no account enumeration
    send(res, { otpSent: true }, { message: "If the account is awaiting verification, a new code was sent" });
  }
);

m.post(
  "/otp/verify",
  {
    summary: "Verify email OTP; signs the user in",
    middleware: [otpVerifyLimiter],
    body: z.object({ email: zEmail, code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code"), guestCart: zGuestCart }),
  },
  async (req, res) => {
    const { email, code, guestCart } = req.valid.body;
    const otp = await Otp.findOne({ email, purpose: "verify_email" });
    if (!otp || otp.expiresAt < new Date()) throw ApiError.badRequest("Code expired. Request a new one.", { code: "OTP_EXPIRED" });
    if (otp.attempts >= MAX_OTP_ATTEMPTS) {
      await otp.deleteOne();
      throw ApiError.tooMany("Too many wrong attempts. Request a new code.", { code: "OTP_LOCKED" });
    }
    if (!(await bcrypt.compare(code, otp.codeHash))) {
      otp.attempts += 1;
      await otp.save();
      throw ApiError.badRequest(`Incorrect code. ${MAX_OTP_ATTEMPTS - otp.attempts} attempt(s) left.`, { code: "OTP_INVALID" });
    }
    await otp.deleteOne();
    const user = await User.findOne({ email });
    if (!user) throw ApiError.badRequest("Account not found", { code: "OTP_INVALID" });
    if (user.status === "banned") throw ApiError.forbidden("This account has been suspended", { code: "ACCOUNT_BANNED" });
    const firstVerification = !user.emailVerified;
    user.emailVerified = true;
    user.emailVerifiedAt ||= new Date();
    if (user.status === "pending") user.status = "active";
    user.lastLoginAt = new Date();
    await user.save();
    if (firstVerification) mail(email, templates.welcome(user.fullName));
    await mergeGuestCart(user._id, guestCart);
    await startSession(req, res, user);
    await recordLogin(req, { user, email, success: true, method: "otp" });
    send(res, { user: publicUser(user) }, { message: "Email verified" });
  }
);

m.post(
  "/login",
  {
    summary: "Sign in with email + password",
    middleware: [authLimiter],
    body: z.object({ email: zEmail, password: z.string().min(1).max(200), guestCart: zGuestCart }),
  },
  async (req, res) => {
    const { email, password, guestCart } = req.valid.body;
    const user = await User.findOne({ email }).select("+password +failedLoginAttempts +lockUntil");
    const invalid = () => ApiError.unauthorized("Invalid email or password", { code: "INVALID_CREDENTIALS" });

    if (!user || user.status === "deleted") {
      await bcrypt.compare(password, await dummyHash()); // equalise timing -> no user enumeration
      await recordLogin(req, { email, success: false, reason: "unknown_email" });
      throw invalid();
    }
    if (user.isLocked()) {
      throw ApiError.tooMany("Too many failed attempts. Try again in 15 minutes or reset your password.", { code: "ACCOUNT_LOCKED" });
    }
    if (!(await user.comparePassword(password))) {
      await user.registerFailedLogin();
      await recordLogin(req, { user, email, success: false, reason: "bad_password" });
      throw invalid();
    }
    if (user.status === "banned") throw ApiError.forbidden("This account has been suspended", { code: "ACCOUNT_BANNED" });
    if (!user.emailVerified || user.status === "pending") {
      await sendOtp(email);
      throw ApiError.forbidden("Please verify your email. We sent you a new code.", { code: "EMAIL_NOT_VERIFIED" });
    }
    await User.updateOne({ _id: user._id }, { $set: { failedLoginAttempts: 0, lastLoginAt: new Date() }, $unset: { lockUntil: 1 } });
    await mergeGuestCart(user._id, guestCart);
    await startSession(req, res, user);
    await recordLogin(req, { user, email, success: true });
    send(res, { user: publicUser(user) }, { message: "Signed in" });
  }
);

m.post("/refresh", { summary: "Rotate refresh token and issue a new access token" }, async (req, res) => {
  const { user } = await rotateSession(req, res);
  send(res, { user: publicUser(user) });
});

m.post("/logout", { summary: "Sign out this device" }, async (req, res) => {
  await endSession(req, res);
  send(res, null, { message: "Signed out" });
});

m.post("/logout-all", { auth: true, summary: "Sign out of every device" }, async (req, res) => {
  await revokeAllSessions(req.user._id);
  clearAuthCookies(res);
  send(res, null, { message: "Signed out everywhere" });
});

m.get("/me", { auth: true, summary: "Current user" }, async (req, res) => {
  send(res, { user: publicUser(req.user) });
});

m.post(
  "/password/forgot",
  { summary: "Email a password reset link", middleware: [mailLimiter], body: z.object({ email: zEmail }) },
  async (req, res) => {
    const user = await User.findOne({ email: req.valid.body.email, status: { $in: ["active", "pending"] } });
    if (user) {
      const token = randomToken(32);
      user.resetPasswordToken = sha256(token);
      user.resetPasswordExpires = new Date(Date.now() + 30 * 60_000);
      await user.save({ validateBeforeSave: false });
      mail(user.email, templates.resetPassword(`${env.FRONTEND_URL}/reset-password/${token}`));
    }
    send(res, null, { message: "If an account exists for that email, a reset link is on its way" });
  }
);

m.post(
  "/password/reset",
  { summary: "Reset password with emailed token", middleware: [authLimiter], body: z.object({ token: z.string().min(20).max(200), password: zPassword }) },
  async (req, res) => {
    const { token, password } = req.valid.body;
    const user = await User.findOne({ resetPasswordToken: sha256(token), resetPasswordExpires: { $gt: new Date() } }).select(
      "+resetPasswordToken"
    );
    if (!user) throw ApiError.badRequest("This reset link is invalid or has expired", { code: "RESET_TOKEN_INVALID" });
    user.password = password;
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    if (user.status === "pending") {
      user.status = "active"; // they proved email ownership
      user.emailVerified = true;
      user.emailVerifiedAt = new Date();
    }
    await user.save();
    await revokeAllSessions(user._id);
    mail(user.email, templates.passwordChanged());
    send(res, null, { message: "Password updated. Please sign in." });
  }
);

m.post(
  "/password/change",
  { auth: true, summary: "Change password (signs out other devices)", body: z.object({ currentPassword: z.string().max(200).optional(), newPassword: zPassword }) },
  async (req, res) => {
    const user = await User.findById(req.user._id).select("+password");
    if (user.password && !(await user.comparePassword(req.valid.body.currentPassword || ""))) {
      throw ApiError.badRequest("Current password is incorrect", { code: "INVALID_CREDENTIALS" });
    }
    user.password = req.valid.body.newPassword;
    if (!user.authProviders.includes("password")) user.authProviders.push("password");
    await user.save();
    await revokeAllSessions(user._id);
    await startSession(req, res, user);
    mail(user.email, templates.passwordChanged());
    send(res, null, { message: "Password changed" });
  }
);

m.get("/sessions", { auth: true, summary: "Active sessions (devices)" }, async (req, res) => {
  const sessions = await Session.find({ user: req.user._id, revokedAt: null, expiresAt: { $gt: new Date() } })
    .sort({ lastUsedAt: -1 })
    .select("ip userAgent createdAt lastUsedAt")
    .lean();
  const currentHash = req.cookies?.rt ? sha256(req.cookies.rt) : null;
  const current = currentHash ? await Session.findOne({ tokenHash: currentHash }).select("_id").lean() : null;
  send(res, sessions.map((s) => ({ ...s, current: String(s._id) === String(current?._id) })));
});

m.delete("/sessions/:id", { auth: true, summary: "Revoke a session", params: z.object({ id: zId }) }, async (req, res) => {
  await Session.updateOne({ _id: req.valid.params.id, user: req.user._id }, { revokedAt: new Date() });
  send(res, null, { message: "Session revoked" });
});

// ---------------------------------------------------------------------------
// Google OAuth 2.0 (authorization code flow, no extra dependencies)
// ---------------------------------------------------------------------------
const googleRedirect = () => `${env.apiPublicUrl}/api/v1/auth/google/callback`;

m.get("/google", { summary: "Start Google sign-in" }, (req, res) => {
  if (!env.googleEnabled) throw ApiError.notFound("Google sign-in is not configured");
  const state = randomToken(16);
  res.cookie("g_state", state, { httpOnly: true, secure: env.cookieSecure, sameSite: "lax", maxAge: 10 * 60_000, path: "/api/v1/auth" });
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: googleRedirect(),
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

m.get("/google/callback", { summary: "Google OAuth callback" }, async (req, res) => {
  const fail = (reason) => res.redirect(`${env.FRONTEND_URL}/sign-in?error=${encodeURIComponent(reason)}`);
  if (!env.googleEnabled) return fail("google_disabled");
  const { code, state } = req.query;
  if (!code || !state || !safeEqual(state, req.cookies?.g_state)) return fail("invalid_state");
  res.clearCookie("g_state", { path: "/api/v1/auth" });

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: String(code),
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: googleRedirect(),
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) return fail("token_exchange_failed");
  const { access_token } = await tokenRes.json();
  const profileRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: `Bearer ${access_token}` } });
  if (!profileRes.ok) return fail("profile_failed");
  const profile = await profileRes.json();
  if (!profile.email || !profile.email_verified) return fail("email_not_verified");

  let user = await User.findOne({ $or: [{ googleId: profile.sub }, { email: profile.email.toLowerCase() }] });
  if (user?.status === "banned") return fail("account_suspended");
  if (!user) {
    user = new User({ email: profile.email, fullName: profile.name, authProviders: ["google"] });
  }
  user.googleId = profile.sub;
  if (!user.authProviders.includes("google")) user.authProviders.push("google");
  if (!user.avatar?.url && profile.picture) user.avatar = { url: profile.picture };
  user.emailVerified = true;
  user.emailVerifiedAt ||= new Date();
  if (user.status === "pending" || user.status === "deleted") user.status = "active";
  user.lastLoginAt = new Date();
  await user.save();
  await startSession(req, res, user);
  await recordLogin(req, { user, email: user.email, success: true, method: "google" });
  res.redirect(`${env.FRONTEND_URL}/?login=google`);
});
