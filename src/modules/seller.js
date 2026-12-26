import mongoose from "mongoose";
import { z } from "zod";
import { ApiError } from "../lib/errors.js";
import { module, zId, zPage, zImage, zMoney } from "../lib/router.js";
import { encrypt, pageMeta, paginate, send, uniqueSlug, escapeRegex, cache } from "../lib/util.js";
import {
  Product,
  Category,
  Order,
  ReturnRequest,
  SellerProfile,
  LedgerEntry,
  Payout,
  Review,
  Question,
  WishlistItem,
  User,
} from "../models/index.js";
import { updateItemStatus, sellerBalances, restoreStock, refund, debitSellerForReturn, deriveOrderStatus } from "../services/commerce.js";
import { audit, notify, destroyImages } from "../services/platform.js";
import { mail, templates } from "../services/email.js";

const m = module("/api/v1/seller", "Seller");
export default m;
const SELLER = { roles: ["seller"] };

// ---------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------
const zStoreBase = {
  storeName: z.string().trim().min(3).max(80),
  description: z.string().trim().max(2000).optional(),
  logo: z.string().url().max(1000).nullable().optional(),
  banner: z.string().url().max(1000).nullable().optional(),
  supportEmail: z.string().email().nullable().optional(),
  supportPhone: z.string().trim().regex(/^\+?[0-9 ]{10,15}$/).nullable().optional(),
  pickupAddress: z.object({
    line1: z.string().trim().min(3).max(200),
    line2: z.string().trim().max(200).optional(),
    city: z.string().trim().min(2).max(80),
    state: z.string().trim().min(2).max(80),
    postalCode: z.string().trim().regex(/^[1-9]\d{5}$/),
  }),
};
const applyBody = z.object({
  ...zStoreBase,
  gstin: z.string().trim().toUpperCase().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, "Invalid GSTIN").optional(),
  pan: z.string().trim().toUpperCase().regex(/^[A-Z]{5}\d{4}[A-Z]$/, "Invalid PAN"),
  bank: z.object({
    accountHolder: z.string().trim().min(2).max(100),
    accountNumber: z.string().trim().regex(/^\d{9,18}$/, "Invalid account number"),
    ifsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "Invalid IFSC"),
    bankName: z.string().trim().max(100).optional(),
  }),
});

m.post("/apply", { auth: true, summary: "Apply to become a seller", body: applyBody }, async (req, res) => {
  if (req.user.role === "admin") throw ApiError.badRequest("Admins cannot apply as sellers");
  const b = req.valid.body;
  let profile = await SellerProfile.findOne({ user: req.user._id });
  if (profile && profile.kycStatus !== "rejected") throw ApiError.conflict("You have already applied", { code: "ALREADY_APPLIED" });
  const data = {
    ...b,
    bank: { accountHolder: b.bank.accountHolder, accountNumberEnc: encrypt(b.bank.accountNumber), accountLast4: b.bank.accountNumber.slice(-4), ifsc: b.bank.ifsc, bankName: b.bank.bankName },
    kycStatus: "pending",
    kycNotes: undefined,
  };
  if (profile) Object.assign(profile, data);
  else profile = new SellerProfile({ ...data, user: req.user._id, slug: await uniqueSlug(SellerProfile, b.storeName) });
  await profile.save();
  const safe = profile.toObject();
  delete safe.pan;
  if (safe.bank) delete safe.bank.accountNumberEnc;
  send(res, safe, { status: 201, message: "Application submitted. We'll review it within 48 hours." });
});

m.get("/profile", { auth: true, summary: "My seller profile / application status" }, async (req, res) => {
  send(res, await SellerProfile.findOne({ user: req.user._id }).lean());
});

m.put("/profile", { ...SELLER, summary: "Update store details", body: z.object(zStoreBase).partial() }, async (req, res) => {
  const p = await SellerProfile.findOneAndUpdate({ user: req.user._id }, req.valid.body, { returnDocument: "after", runValidators: true });
  if (!p) throw ApiError.notFound("Seller profile not found");
  send(res, p);
});

async function approvedSeller(req) {
  if (req.user.role === "admin") return null;
  const p = await SellerProfile.findOne({ user: req.user._id }).lean();
  if (!p || p.kycStatus !== "approved") throw ApiError.forbidden("Your seller account is not active", { code: "SELLER_NOT_APPROVED" });
  return p;
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------
const variantBody = z.object({
  _id: zId.optional(),
  sku: z.string().trim().min(1).max(64),
  attributes: z.record(z.string().max(30), z.string().max(60)).default({}),
  price: zMoney,
  mrp: zMoney,
  stock: z.coerce.number().int().min(0).max(1_000_000),
  lowStockThreshold: z.coerce.number().int().min(0).max(1000).optional(),
  images: z.array(zImage).max(8).optional(),
  isActive: z.boolean().optional(),
});
export const productBody = z.object({
  name: z.string().trim().min(3).max(200),
  description: z.string().trim().min(20).max(10000),
  highlights: z.array(z.string().trim().max(200)).max(10).optional(),
  brand: z.string().trim().max(80).optional(),
  categoryId: zId,
  tags: z.array(z.string().trim().max(40)).max(20).optional(),
  images: z.array(zImage).min(1, "Add at least one image").max(10),
  variants: z.array(variantBody).min(1).max(100),
  specs: z.array(z.object({ key: z.string().trim().max(60), value: z.string().trim().max(300) })).max(40).optional(),
  hsnCode: z.string().trim().regex(/^\d{4,8}$/, "HSN must be 4–8 digits").optional(),
  taxRate: z.coerce.number().refine((v) => [0, 3, 5, 12, 18, 28].includes(v), "Invalid GST rate").optional(),
  weightGrams: z.coerce.number().int().min(0).max(100000).optional(),
  seo: z.object({ title: z.string().max(70).optional(), description: z.string().max(160).optional() }).optional(),
});

function checkVariants(variants) {
  const skus = variants.map((v) => v.sku.toLowerCase());
  if (new Set(skus).size !== skus.length) throw ApiError.unprocessable("SKUs must be unique within a product");
  for (const v of variants) if (v.mrp < v.price) throw ApiError.unprocessable(`MRP must be ≥ price for SKU ${v.sku}`);
}

async function notifyWishlisters(before, after) {
  const restocked = before.totalStock === 0 && after.totalStock > 0;
  const dropped = after.priceMin < before.priceMin;
  if (!restocked && !dropped) return;
  const watchers = await WishlistItem.find({ product: after._id }).populate("user", "email status").lean();
  for (const w of watchers) {
    if (!w.user || w.user.status !== "active") continue;
    if (restocked) {
      mail(w.user.email, templates.backInStock(after));
      notify(w.user._id, { title: "Back in stock", body: after.name, link: `/product/${after.slug}`, type: "wishlist" });
    } else if (w.priceAtAdd && after.priceMin <= w.priceAtAdd * 0.95) {
      mail(w.user.email, templates.priceDrop(after, w.priceAtAdd));
      notify(w.user._id, { title: "Price drop", body: after.name, link: `/product/${after.slug}`, type: "wishlist" });
      await WishlistItem.updateOne({ _id: w._id }, { priceAtAdd: after.priceMin });
    }
  }
}

const ownProduct = async (req, id) => {
  const p = await Product.findOne({ _id: id, ...(req.user.role !== "admin" && { seller: req.user._id }) });
  if (!p) throw ApiError.notFound("Product not found");
  return p;
};

m.get(
  "/products",
  { ...SELLER, summary: "My products", query: z.object({ ...zPage, status: z.string().max(20).optional(), q: z.string().max(100).optional(), lowStock: z.enum(["true"]).optional() }) },
  async (req, res) => {
    const q = req.valid.query;
    const pg = paginate(q);
    const filter = { seller: req.user._id };
    if (q.status) filter.status = q.status;
    if (q.q) filter.name = new RegExp(escapeRegex(q.q), "i");
    if (q.lowStock) filter.totalStock = { $lte: 5 };
    const [items, total] = await Promise.all([
      Product.find(filter).sort({ updatedAt: -1 }).skip(pg.skip).limit(pg.limit).populate("category", "name slug").lean(),
      Product.countDocuments(filter),
    ]);
    send(res, items, { meta: pageMeta(pg, total) });
  }
);

m.get("/products/:id", { ...SELLER, summary: "Get my product", params: z.object({ id: zId }) }, async (req, res) => {
  send(res, await ownProduct(req, req.valid.params.id));
});

m.post("/products", { ...SELLER, summary: "Create product (draft)", body: productBody }, async (req, res) => {
  await approvedSeller(req);
  const { categoryId, ...b } = req.valid.body;
  checkVariants(b.variants);
  if (!(await Category.exists({ _id: categoryId, isActive: true }))) throw ApiError.badRequest("Invalid category");
  const product = await Product.create({ ...b, category: categoryId, seller: req.user._id, slug: await uniqueSlug(Product, b.name), status: "draft" });
  send(res, product, { status: 201, message: "Product saved as draft" });
});

m.put("/products/:id", { ...SELLER, summary: "Update product", params: z.object({ id: zId }), body: productBody }, async (req, res) => {
  const product = await ownProduct(req, req.valid.params.id);
  const before = { totalStock: product.totalStock, priceMin: product.priceMin };
  const { categoryId, variants, ...b } = req.valid.body;
  checkVariants(variants);
  if (!(await Category.exists({ _id: categoryId, isActive: true }))) throw ApiError.badRequest("Invalid category");
  const oldImageIds = [...product.images, ...product.variants.flatMap((v) => v.images || [])].map((i) => i.publicId).filter(Boolean);
  Object.assign(product, b, { category: categoryId });
  // Keep existing variant ids so carts / orders keep pointing at the right variant.
  product.variants = variants.map((v) => {
    const existing = v._id && product.variants.id(v._id);
    return existing ? Object.assign(existing, v) : v;
  });
  if (product.status === "rejected") product.status = "draft";
  await product.save();
  const newIds = new Set([...product.images, ...product.variants.flatMap((v) => v.images || [])].map((i) => i.publicId));
  destroyImages(oldImageIds.filter((id) => !newIds.has(id)));
  cache.del("cms:");
  notifyWishlisters(before, product).catch(() => {});
  send(res, product, { message: "Product updated" });
});

m.patch(
  "/products/:id/stock",
  { ...SELLER, summary: "Quick stock / price update for one variant", params: z.object({ id: zId }), body: z.object({ variantId: zId, stock: z.coerce.number().int().min(0).optional(), price: zMoney.optional(), mrp: zMoney.optional() }) },
  async (req, res) => {
    const product = await ownProduct(req, req.valid.params.id);
    const before = { totalStock: product.totalStock, priceMin: product.priceMin };
    const v = product.variants.id(req.valid.body.variantId);
    if (!v) throw ApiError.notFound("Variant not found");
    const { stock, price, mrp } = req.valid.body;
    if (stock != null) v.stock = stock;
    if (price != null) v.price = price;
    if (mrp != null) v.mrp = mrp;
    await product.save();
    notifyWishlisters(before, product).catch(() => {});
    send(res, product);
  }
);

m.post("/products/:id/submit", { ...SELLER, summary: "Submit product for review / publish", params: z.object({ id: zId }) }, async (req, res) => {
  const profile = await approvedSeller(req);
  const product = await ownProduct(req, req.valid.params.id);
  if (!["draft", "rejected", "archived"].includes(product.status)) throw ApiError.badRequest(`Product is already ${product.status}`);
  const auto = req.user.role === "admin" || profile?.autoApproveProducts;
  product.status = auto ? "published" : "pending_review";
  if (auto) product.publishedAt ||= new Date();
  product.rejectionReason = undefined;
  await product.save();
  cache.del("cms:");
  send(res, product, { message: auto ? "Product is live" : "Submitted for review" });
});

m.post("/products/:id/archive", { ...SELLER, summary: "Unlist product", params: z.object({ id: zId }) }, async (req, res) => {
  const product = await ownProduct(req, req.valid.params.id);
  product.status = "archived";
  await product.save();
  cache.del("cms:");
  send(res, product, { message: "Product unlisted" });
});

m.delete("/products/:id", { ...SELLER, summary: "Delete product (archives if it has orders)", params: z.object({ id: zId }) }, async (req, res) => {
  const product = await ownProduct(req, req.valid.params.id);
  if (await Order.exists({ "items.product": product._id })) {
    product.status = "archived";
    await product.save();
    return send(res, null, { message: "Product has orders, so it was archived instead of deleted" });
  }
  await product.deleteOne();
  destroyImages([...product.images, ...product.variants.flatMap((v) => v.images || [])].map((i) => i.publicId));
  audit(req, "product.delete", "Product", product._id, { name: product.name });
  cache.del("cms:");
  send(res, null, { message: "Product deleted" });
});

// ---- CSV bulk import / export ----
function parseCsv(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}
const CSV_COLUMNS = ["name", "description", "brand", "categorySlug", "sku", "price", "mrp", "stock", "size", "color", "taxRate", "hsnCode", "imageUrl", "tags"];

m.get("/products-template.csv", { ...SELLER, summary: "CSV import template" }, (_req, res) => {
  res.type("text/csv").send(`${CSV_COLUMNS.join(",")}\n"Cotton T-Shirt","Soft breathable 100% cotton tee for everyday wear",Acme,men-clothing,TS-BLK-M,499,799,25,M,Black,5,6109,https://example.com/tee.jpg,"tshirt,cotton"\n`);
});

m.post(
  "/products/import",
  { ...SELLER, summary: "Bulk import products from CSV (rows with the same name become variants)", body: z.object({ csv: z.string().min(10).max(1_000_000) }) },
  async (req, res) => {
    await approvedSeller(req);
    const [header, ...rows] = parseCsv(req.valid.body.csv);
    const idx = Object.fromEntries(header.map((h, i) => [h.trim(), i]));
    for (const col of ["name", "description", "categorySlug", "sku", "price", "stock"]) {
      if (idx[col] == null) throw ApiError.badRequest(`Missing column "${col}"`);
    }
    const cats = new Map((await Category.find().select("slug").lean()).map((c) => [c.slug, c._id]));
    const groups = new Map();
    const errors = [];
    rows.forEach((r, i) => {
      const get = (k) => (idx[k] != null ? (r[idx[k]] || "").trim() : "");
      const line = i + 2;
      const price = Math.round(Number(get("price")) * 100);
      const mrp = Math.round(Number(get("mrp") || get("price")) * 100);
      const stock = Number(get("stock"));
      if (!get("name") || !cats.has(get("categorySlug")) || !(price >= 0) || !(stock >= 0) || !get("sku")) {
        errors.push({ line, message: "Invalid name, categorySlug, price, stock or sku" });
        return;
      }
      const key = get("name").toLowerCase();
      if (!groups.has(key)) {
        groups.set(key, {
          name: get("name"),
          description: get("description").length >= 20 ? get("description") : `${get("description")} — ${get("name")}`.padEnd(20, "."),
          brand: get("brand") || undefined,
          category: cats.get(get("categorySlug")),
          taxRate: [0, 3, 5, 12, 18, 28].includes(Number(get("taxRate"))) ? Number(get("taxRate")) : 18,
          hsnCode: get("hsnCode") || undefined,
          tags: get("tags") ? get("tags").split(",").map((t) => t.trim()).filter(Boolean) : [],
          images: get("imageUrl") ? [{ url: get("imageUrl") }] : [],
          variants: [],
        });
      }
      const attrs = {};
      if (get("size")) attrs.size = get("size");
      if (get("color")) attrs.color = get("color");
      groups.get(key).variants.push({ sku: get("sku"), price, mrp: Math.max(mrp, price), stock, attributes: attrs });
    });
    let created = 0;
    for (const g of groups.values()) {
      try {
        await Product.create({ ...g, seller: req.user._id, slug: await uniqueSlug(Product, g.name), status: "draft" });
        created++;
      } catch (err) {
        errors.push({ product: g.name, message: err.message });
      }
    }
    send(res, { created, errors }, { message: `${created} product(s) imported as drafts` });
  }
);

m.get("/products-export.csv", { ...SELLER, summary: "Export my catalog as CSV" }, async (req, res) => {
  const products = await Product.find({ seller: req.user._id }).populate("category", "slug").lean();
  const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [CSV_COLUMNS.join(",")];
  for (const p of products) {
    for (const v of p.variants) {
      lines.push([p.name, p.description, p.brand, p.category?.slug, v.sku, v.price / 100, v.mrp / 100, v.stock, v.attributes?.size, v.attributes?.color, p.taxRate, p.hsnCode, p.images?.[0]?.url, (p.tags || []).join(",")].map(q).join(","));
    }
  }
  res.setHeader("Content-Disposition", 'attachment; filename="catalog.csv"');
  res.type("text/csv").send(lines.join("\n"));
});

// ---------------------------------------------------------------------------
// Orders & fulfilment
// ---------------------------------------------------------------------------
const sellerView = (order, sellerId) => {
  const o = order.toObject ? order.toObject() : order;
  const items = o.items.filter((i) => String(i.seller) === String(sellerId));
  return {
    _id: o._id,
    orderNumber: o.orderNumber,
    status: o.status,
    createdAt: o.createdAt,
    payment: { method: o.payment.method, status: o.payment.status },
    shippingAddress: o.shippingAddress,
    gift: o.gift,
    notes: o.notes,
    items,
    sellerTotal: items.filter((i) => i.status !== "cancelled").reduce((s, i) => s + i.lineTotal - i.discount, 0),
  };
};

m.get(
  "/orders",
  { ...SELLER, summary: "Orders containing my items", query: z.object({ ...zPage, itemStatus: z.string().max(30).optional(), q: z.string().max(40).optional() }) },
  async (req, res) => {
    const q = req.valid.query;
    const pg = paginate(q);
    const elem = { seller: req.user._id, ...(q.itemStatus && { status: q.itemStatus }) };
    const filter = { items: { $elemMatch: elem }, status: { $nin: ["pending_payment", "payment_failed"] } };
    if (q.q) filter.orderNumber = new RegExp(escapeRegex(q.q), "i");
    const [orders, total] = await Promise.all([
      Order.find(filter).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(),
      Order.countDocuments(filter),
    ]);
    send(res, orders.map((o) => sellerView(o, req.user._id)), { meta: pageMeta(pg, total) });
  }
);

m.get("/orders/:id", { ...SELLER, summary: "Order detail (my items only)", params: z.object({ id: zId }) }, async (req, res) => {
  const order = await Order.findOne({ _id: req.valid.params.id, "items.seller": req.user._id }).lean();
  if (!order) throw ApiError.notFound("Order not found");
  send(res, sellerView(order, req.user._id));
});

m.patch(
  "/orders/:id/items/:itemId",
  {
    ...SELLER,
    summary: "Update fulfilment status of my item",
    params: z.object({ id: zId, itemId: zId }),
    body: z.object({
      status: z.enum(["packed", "shipped", "out_for_delivery", "delivered", "cancelled"]),
      tracking: z.object({ carrier: z.string().trim().max(60), trackingNumber: z.string().trim().max(60), url: z.string().url().max(500).optional() }).optional(),
      note: z.string().trim().max(300).optional(),
    }),
  },
  async (req, res) => {
    const order = await Order.findOne({ _id: req.valid.params.id });
    const item = order?.items.id(req.valid.params.itemId);
    if (!item || (req.user.role !== "admin" && String(item.seller) !== String(req.user._id))) throw ApiError.notFound("Order item not found");
    if (["pending_payment", "payment_failed"].includes(order.status)) throw ApiError.badRequest("Order is awaiting payment");
    const { status, tracking, note } = req.valid.body;
    await updateItemStatus(order, item, status, req.user, { tracking, note });
    audit(req, "order.item_status", "Order", order._id, { item: item._id, status });
    send(res, sellerView(order, req.user.role === "admin" ? item.seller : req.user._id));
  }
);

// ---------------------------------------------------------------------------
// Returns
// ---------------------------------------------------------------------------
/** Shared by seller and admin. approve -> receive (restock + refund) | reject */
export async function processReturn(rr, action, actor, note) {
  const order = await Order.findById(rr.order);
  const item = order.items.id(rr.item);
  const push = (status) => rr.history.push({ status, by: actor._id, note, at: new Date() });
  if (action === "approve") {
    if (rr.status !== "requested") throw ApiError.badRequest(`Return is ${rr.status}`);
    rr.status = "approved";
    push("approved");
  } else if (action === "reject") {
    if (!["requested", "approved"].includes(rr.status)) throw ApiError.badRequest(`Return is ${rr.status}`);
    rr.status = "rejected";
    push("rejected");
    item.status = "delivered";
    item.history.push({ status: "delivered", by: actor._id, note: `Return rejected: ${note || ""}` });
  } else if (action === "receive") {
    if (rr.status !== "approved") throw ApiError.badRequest("Approve the return first");
    rr.status = "picked_up";
    push("picked_up");
    item.status = "returned";
    item.history.push({ status: "returned", by: actor._id });
    await restoreStock([{ product: item.product, variant: item.variant, qty: item.qty }]);
    await order.save();
    await refund(order, rr.refundAmount, { reason: `Return: ${rr.reason}`, itemId: item._id, to: rr.refundTo });
    await debitSellerForReturn(order, item, rr.refundAmount);
    item.status = "refunded";
    item.refundedAmount = rr.refundAmount;
    item.history.push({ status: "refunded", by: actor._id });
    rr.status = "refunded";
    push("refunded");
  }
  order.status = deriveOrderStatus(order);
  await order.save();
  await rr.save();
  notify(rr.user, { title: `Return ${rr.status.replace("_", " ")}`, body: item.name, link: `/account/orders/${order._id}`, type: "return" });
  return rr;
}

m.get("/returns", { ...SELLER, summary: "Returns for my items", query: z.object({ status: z.string().max(20).optional() }) }, async (req, res) => {
  const filter = { seller: req.user._id, ...(req.valid.query.status && { status: req.valid.query.status }) };
  send(res, await ReturnRequest.find(filter).sort({ createdAt: -1 }).limit(200).populate("order", "orderNumber items").lean());
});

m.patch(
  "/returns/:id",
  { ...SELLER, summary: "Approve / reject / mark received", params: z.object({ id: zId }), body: z.object({ action: z.enum(["approve", "reject", "receive"]), note: z.string().max(300).optional() }) },
  async (req, res) => {
    const rr = await ReturnRequest.findOne({ _id: req.valid.params.id, ...(req.user.role !== "admin" && { seller: req.user._id }) });
    if (!rr) throw ApiError.notFound("Return not found");
    await processReturn(rr, req.valid.body.action, req.user, req.valid.body.note);
    audit(req, `return.${req.valid.body.action}`, "ReturnRequest", rr._id);
    send(res, rr);
  }
);

// ---------------------------------------------------------------------------
// Money & analytics
// ---------------------------------------------------------------------------
m.get("/earnings", { ...SELLER, summary: "Balances, ledger and payouts", query: z.object(zPage) }, async (req, res) => {
  const pg = paginate(req.valid.query);
  const [balances, ledger, total, payouts] = await Promise.all([
    sellerBalances(req.user._id),
    LedgerEntry.find({ seller: req.user._id }).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).populate("order", "orderNumber").lean(),
    LedgerEntry.countDocuments({ seller: req.user._id }),
    Payout.find({ seller: req.user._id }).sort({ createdAt: -1 }).limit(50).lean(),
  ]);
  send(res, { balances, ledger, payouts }, { meta: pageMeta(pg, total) });
});

m.get("/analytics", { ...SELLER, summary: "Sales analytics", query: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }) }, async (req, res) => {
  const since = new Date(Date.now() - req.valid.query.days * 86400_000);
  const sid = new mongoose.Types.ObjectId(String(req.user._id));
  const base = [
    { $match: { "items.seller": sid, createdAt: { $gte: since }, status: { $nin: ["pending_payment", "payment_failed"] } } },
    { $unwind: "$items" },
    { $match: { "items.seller": sid, "items.status": { $ne: "cancelled" } } },
  ];
  const [daily, top, totals, lowStock, pendingItems, ratingDoc] = await Promise.all([
    Order.aggregate([
      ...base,
      { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, revenue: { $sum: { $subtract: ["$items.lineTotal", "$items.discount"] } }, units: { $sum: "$items.qty" }, orders: { $addToSet: "$_id" } } },
      { $project: { _id: 0, date: "$_id", revenue: 1, units: 1, orders: { $size: "$orders" } } },
      { $sort: { date: 1 } },
    ]),
    Order.aggregate([
      ...base,
      { $group: { _id: "$items.product", name: { $first: "$items.name" }, revenue: { $sum: { $subtract: ["$items.lineTotal", "$items.discount"] } }, units: { $sum: "$items.qty" } } },
      { $sort: { revenue: -1 } },
      { $limit: 5 },
    ]),
    Order.aggregate([
      ...base,
      { $group: { _id: null, revenue: { $sum: { $subtract: ["$items.lineTotal", "$items.discount"] } }, units: { $sum: "$items.qty" }, orders: { $addToSet: "$_id" } } },
    ]),
    Product.find({ seller: sid, status: "published", totalStock: { $lte: 5 } }).select("name slug totalStock variants.sku variants.stock").limit(20).lean(),
    Order.countDocuments({ items: { $elemMatch: { seller: sid, status: { $in: ["confirmed", "packed"] } } } }),
    SellerProfile.findOne({ user: sid }).select("rating").lean(),
  ]);
  const returns = await ReturnRequest.countDocuments({ seller: sid, createdAt: { $gte: since } });
  const t = totals[0] || { revenue: 0, units: 0, orders: [] };
  send(res, {
    totals: { revenue: t.revenue, units: t.units, orders: t.orders.length, returns, returnRate: t.units ? Math.round((returns / t.units) * 1000) / 10 : 0 },
    daily,
    topProducts: top,
    lowStock,
    pendingFulfilment: pendingItems,
    rating: ratingDoc?.rating,
    balances: await sellerBalances(sid),
  });
});

m.get("/reviews", { ...SELLER, summary: "Reviews on my products", query: z.object(zPage) }, async (req, res) => {
  const pg = paginate(req.valid.query);
  const ids = await Product.find({ seller: req.user._id }).distinct("_id");
  const [items, total] = await Promise.all([
    Review.find({ product: { $in: ids } }).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).populate("product", "name slug").populate("user", "fullName").lean(),
    Review.countDocuments({ product: { $in: ids } }),
  ]);
  send(res, items, { meta: pageMeta(pg, total) });
});

m.post("/reviews/:id/reply", { ...SELLER, summary: "Reply to a review", params: z.object({ id: zId }), body: z.object({ text: z.string().trim().min(2).max(1000) }) }, async (req, res) => {
  const review = await Review.findById(req.valid.params.id);
  const product = review && (await Product.findOne({ _id: review.product, seller: req.user._id }).select("_id").lean());
  if (!product) throw ApiError.notFound("Review not found");
  review.sellerReply = { text: req.valid.body.text, at: new Date() };
  await review.save();
  send(res, review);
});

m.get("/questions", { ...SELLER, summary: "Unanswered questions on my products" }, async (req, res) => {
  const ids = await Product.find({ seller: req.user._id }).distinct("_id");
  send(res, await Question.find({ product: { $in: ids }, "answers.0": { $exists: false } }).sort({ createdAt: -1 }).limit(100).populate("product", "name slug").lean());
});

// Used by admin approval
export async function setSellerDecision(profile, approved, notes) {
  profile.kycStatus = approved ? "approved" : "rejected";
  profile.kycNotes = notes;
  if (approved) profile.approvedAt = new Date();
  await profile.save();
  const user = await User.findById(profile.user);
  if (approved && user.role === "user") {
    user.role = "seller";
    await user.save();
  }
  mail(user.email, templates.sellerDecision(approved, notes));
  notify(user._id, { title: approved ? "Seller account approved" : "Seller application update", link: "/seller", type: "seller" });
  return profile;
}
