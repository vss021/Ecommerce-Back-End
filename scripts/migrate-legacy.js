/**
 * One-off migration from the v1 schema (USER / PRODUCTMODEL / ORDERMODEL collections) to v2.
 *
 *   npm run migrate:legacy -- --dry-run     # report only
 *   npm run migrate:legacy                  # apply
 *
 * What it does (idempotent; safe to re-run):
 *  - users:     role "moderator" -> "seller"; phoneNumber -> phone; avater -> avatar;
 *               pending users with a verified email -> active
 *  - sellers:   creates an approved SellerProfile for every former moderator (fill KYC later in admin)
 *  - products:  copies `productmodels` -> `products` (price float rupees -> paise, inventoryCount -> one variant,
 *               categories[] strings -> Category docs). Old collections are left untouched.
 * Old carts/orders are NOT migrated (different pricing model); they stay in `cartmodels` / `ordermodels`.
 */
import mongoose from "mongoose";
import { connectDB } from "../src/config/db.js";
import { Product, Category, SellerProfile } from "../src/models/index.js";
import { slugify, uniqueSlug } from "../src/lib/util.js";

const dry = process.argv.includes("--dry-run");
await connectDB();
const db = mongoose.connection.db;
const log = (...a) => console.log(dry ? "[dry-run]" : "", ...a);

// ---- users ----
const users = db.collection("users");
const legacyUsers = await users.find({ $or: [{ role: "moderator" }, { phoneNumber: { $exists: true } }, { avater: { $exists: true } }] }).toArray();
log(`users to update: ${legacyUsers.length}`);
for (const u of legacyUsers) {
  const set = {};
  const unset = {};
  if (u.role === "moderator") set.role = "seller";
  if (u.phoneNumber != null) {
    set.phone = String(u.phoneNumber);
    unset.phoneNumber = 1;
  }
  if (u.avater) {
    set.avatar = { url: u.avater.url, publicId: u.avater.public_id };
    unset.avater = 1;
  }
  if (u.emailVerified && u.status === "pending") set.status = "active";
  if (!dry) await users.updateOne({ _id: u._id }, { $set: set, ...(Object.keys(unset).length && { $unset: unset }) });
  if (u.role === "moderator" && !dry && !(await SellerProfile.exists({ user: u._id }))) {
    const name = u.fullName || u.email.split("@")[0];
    await SellerProfile.create({ user: u._id, storeName: name, slug: await uniqueSlug(SellerProfile, name), kycStatus: "approved", approvedAt: new Date(), kycNotes: "Migrated from v1 — complete KYC details" });
  }
}

// ---- products ----
const old = await db.collection("productmodels").find().toArray().catch(() => []);
log(`legacy products: ${old.length}`);
const catCache = new Map();
async function categoryFor(names = []) {
  const name = (names[0] || "Uncategorised").trim();
  if (catCache.has(name)) return catCache.get(name);
  let c = await Category.findOne({ slug: slugify(name) });
  if (!c && !dry) c = await Category.create({ name, slug: slugify(name) });
  catCache.set(name, c);
  return c;
}
let migrated = 0;
for (const p of old) {
  if (await Product.exists({ _id: p._id })) continue;
  const cat = await categoryFor(p.categories);
  const price = Math.round((p.finalPrice ?? p.price ?? 0) * 100);
  const mrp = Math.max(price, Math.round((p.price ?? 0) * 100));
  const doc = {
    _id: p._id,
    seller: p.productAddedBy,
    name: p.productName,
    slug: await uniqueSlug(Product, p.productName || "product"),
    description: (p.description || p.productName || "").padEnd(20, "."),
    brand: p.brand,
    category: cat?._id,
    images: (p.imageUrls || []).filter((i) => i.url).map((i) => ({ url: i.url, publicId: i.public_id, alt: i.imageAltText })),
    variants: [{ sku: `LEGACY-${String(p._id).slice(-6)}`, price, mrp, stock: p.inventoryCount || 0 }],
    status: p.isAvailable === false ? "archived" : "draft", // sellers re-submit after adding images
    soldCount: p.purchaseCount || 0,
  };
  if (!dry) await Product.create(doc);
  migrated++;
}
log(`products migrated: ${migrated} (as drafts; sellers review & submit)`);
await mongoose.disconnect();
