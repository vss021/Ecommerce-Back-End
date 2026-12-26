import crypto from "node:crypto";
import mongoose from "mongoose";
import { env } from "../config/env.js";

/** Standard success envelope */
export const send = (res, data, { status = 200, meta, message } = {}) =>
  res.status(status).json({ success: true, ...(message && { message }), data, ...(meta && { meta }) });

export const sha256 = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
export const randomOtp = (digits = 6) => String(crypto.randomInt(0, 10 ** digits)).padStart(digits, "0");
export const safeEqual = (a, b) => {
  const ba = Buffer.from(String(a ?? ""));
  const bb = Buffer.from(String(b ?? ""));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};

export const isObjectId = (v) => mongoose.isValidObjectId(v) && String(new mongoose.Types.ObjectId(String(v))) === String(v);
export const oid = (v) => new mongoose.Types.ObjectId(String(v));

export function slugify(text) {
  return String(text)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export async function uniqueSlug(Model, base, excludeId) {
  const root = slugify(base) || "item";
  let slug = root;
  for (let i = 0; i < 50; i++) {
    const exists = await Model.exists({ slug, ...(excludeId && { _id: { $ne: excludeId } }) });
    if (!exists) return slug;
    slug = `${root}-${crypto.randomBytes(3).toString("hex")}`;
  }
  return `${root}-${Date.now()}`;
}

export const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function paginate(query) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  return { page, limit, skip: (page - 1) * limit };
}
export const pageMeta = ({ page, limit }, total) => ({ page, limit, total, pages: Math.ceil(total / limit) || 1 });

// ---- AES-256-GCM for sensitive fields (bank account numbers) ----
function key() {
  const hex = env.ENCRYPTION_KEY;
  if (hex && /^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
  return crypto.createHash("sha256").update(env.accessSecret).digest();
}
export function encrypt(plain) {
  if (plain == null || plain === "") return plain;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}
export function decrypt(payload) {
  if (!payload) return payload;
  const [iv, tag, data] = String(payload).split(".");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

/** Tiny in-memory TTL cache (swap for Redis when running multiple instances). */
const store = new Map();
export const cache = {
  async wrap(key, ttlMs, fn) {
    const hit = store.get(key);
    if (hit && hit.exp > Date.now()) return hit.value;
    const value = await fn();
    store.set(key, { value, exp: Date.now() + ttlMs });
    return value;
  },
  del(prefix) {
    for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
  },
  clear: () => store.clear(),
};

export const formatINR = (paise) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: env.CURRENCY }).format((paise || 0) / 100);
