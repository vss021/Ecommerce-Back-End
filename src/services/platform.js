import crypto from "node:crypto";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { ApiError } from "../lib/errors.js";
import { AuditLog, Notification } from "../models/index.js";

/** Append-only audit trail for privileged actions. Never throws. */
export function audit(req, action, entityType, entityId, changes) {
  AuditLog.create({
    actor: req.user?._id,
    actorRole: req.user?.role,
    action,
    entityType,
    entityId: entityId && String(entityId),
    changes,
    ip: req.ip,
  }).catch((err) => logger.error({ err: err.message }, "audit write failed"));
}

export function notify(userId, { title, body, link, type = "info" }) {
  Notification.create({ user: userId, title, body, link, type }).catch((err) =>
    logger.error({ err: err.message }, "notification write failed")
  );
}

// ---------- Uploads: browser uploads directly to Cloudinary with a server-issued signature ----------
const ALLOWED_FOLDERS = ["products", "avatars", "reviews", "returns", "stores", "banners", "categories"];

export function signUpload(user, folderKey) {
  if (!ALLOWED_FOLDERS.includes(folderKey)) throw ApiError.badRequest("Invalid upload folder");
  if (!env.cloudinaryEnabled) {
    return { enabled: false, message: "Cloudinary is not configured; paste an image URL instead." };
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = `${env.UPLOAD_FOLDER}/${folderKey}/${user._id}`;
  const params = { folder, timestamp, allowed_formats: "jpg,jpeg,png,webp,avif" };
  const toSign = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
  const signature = crypto.createHash("sha1").update(toSign + env.CLOUDINARY_API_SECRET).digest("hex");
  return {
    enabled: true,
    uploadUrl: `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/image/upload`,
    apiKey: env.CLOUDINARY_API_KEY,
    maxBytes: 5 * 1024 * 1024,
    ...params,
    signature,
  };
}

/** Deletes Cloudinary assets in the background when products / avatars are replaced. */
export async function destroyImages(publicIds = []) {
  if (!env.cloudinaryEnabled || !publicIds.length) return;
  const { v2: cloudinary } = await import("cloudinary");
  cloudinary.config({
    cloud_name: env.CLOUDINARY_CLOUD_NAME,
    api_key: env.CLOUDINARY_API_KEY,
    api_secret: env.CLOUDINARY_API_SECRET,
  });
  for (const id of publicIds.filter(Boolean)) {
    cloudinary.uploader.destroy(id).catch((err) => logger.warn({ err: err.message, id }, "cloudinary destroy failed"));
  }
}
