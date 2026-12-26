import mongoose from "mongoose";
import { z } from "zod";
import { ApiError } from "../lib/errors.js";
import { module, zId, zPage, zMoney } from "../lib/router.js";
import { cache, escapeRegex, pageMeta, paginate, send, uniqueSlug } from "../lib/util.js";
import {
  User,
  Order,
  Product,
  Category,
  Coupon,
  Banner,
  Review,
  ReturnRequest,
  SellerProfile,
  LedgerEntry,
  Payout,
  AuditLog,
  Subscriber,
  SupportTicket,
  LoginHistory,
} from "../models/index.js";
import { updateItemStatus, cancelItems, refund } from "../services/commerce.js";
import { audit, notify } from "../services/platform.js";
import { revokeAllSessions } from "../services/session.js";
import { mail, templates } from "../services/email.js";
import { processReturn, setSellerDecision } from "./seller.js";
import { recomputeRating } from "./catalog.js";

const m = module("/api/v1/admin", "Admin");
export default m;
const ADMIN = { roles: ["admin"] };
const PAID_STATUSES = ["confirmed", "processing", "shipped", "delivered", "completed"];

const dateRange = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() });
const rangeFilter = ({ from, to }, field = "createdAt") =>
  from || to ? { [field]: { ...(from && { $gte: from }), ...(to && { $lte: to }) } } : {};

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
m.get("/stats", { ...ADMIN, summary: "Dashboard KPIs", query: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }) }, async (req, res) => {
  const since = new Date(Date.now() - req.valid.query.days * 86400_000);
  const sold = { status: { $in: PAID_STATUSES }, createdAt: { $gte: since } };
  const [revenue, daily, statusBreakdown, payMethods, topProducts, topCategories, counts] = await Promise.all([
    Order.aggregate([{ $match: sold }, { $group: { _id: null, gmv: { $sum: "$pricing.total" }, orders: { $sum: 1 }, discount: { $sum: "$pricing.discount" } } }]),
    Order.aggregate([
      { $match: sold },
      { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, revenue: { $sum: "$pricing.total" }, orders: { $sum: 1 } } },
      { $project: { _id: 0, date: "$_id", revenue: 1, orders: 1 } },
      { $sort: { date: 1 } },
    ]),
    Order.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
    Order.aggregate([{ $match: sold }, { $group: { _id: "$payment.method", count: { $sum: 1 }, amount: { $sum: "$pricing.total" } } }]),
    Order.aggregate([
      { $match: sold },
      { $unwind: "$items" },
      { $match: { "items.status": { $ne: "cancelled" } } },
      { $group: { _id: "$items.product", name: { $first: "$items.name" }, units: { $sum: "$items.qty" }, revenue: { $sum: "$items.lineTotal" } } },
      { $sort: { revenue: -1 } },
      { $limit: 8 },
    ]),
    Order.aggregate([
      { $match: sold },
      { $unwind: "$items" },
      { $lookup: { from: "products", localField: "items.product", foreignField: "_id", as: "p", pipeline: [{ $project: { category: 1 } }] } },
      { $lookup: { from: "categories", localField: "p.0.category", foreignField: "_id", as: "c", pipeline: [{ $project: { name: 1 } }] } },
      { $group: { _id: { $first: "$c.name" }, revenue: { $sum: "$items.lineTotal" } } },
      { $sort: { revenue: -1 } },
      { $limit: 6 },
    ]),
    Promise.all([
      User.countDocuments({ createdAt: { $gte: since }, status: "active" }),
      User.countDocuments({ status: "active" }),
      SellerProfile.countDocuments({ kycStatus: "approved" }),
      SellerProfile.countDocuments({ kycStatus: "pending" }),
      Product.countDocuments({ status: "pending_review" }),
      Product.countDocuments({ status: "published" }),
      Product.countDocuments({ status: "published", totalStock: 0 }),
      ReturnRequest.countDocuments({ status: { $in: ["requested", "approved"] } }),
      SupportTicket.countDocuments({ status: { $in: ["open", "pending"] } }),
      Order.countDocuments({ items: { $elemMatch: { status: { $in: ["confirmed", "packed"] } } } }),
    ]),
  ]);
  const r = revenue[0] || { gmv: 0, orders: 0, discount: 0 };
  const [newUsers, totalUsers, activeSellers, pendingSellers, pendingProducts, liveProducts, outOfStock, openReturns, openTickets, toFulfil] = counts;
  send(res, {
    kpis: { gmv: r.gmv, orders: r.orders, aov: r.orders ? Math.round(r.gmv / r.orders) : 0, discount: r.discount, newUsers, totalUsers, activeSellers, liveProducts, outOfStock },
    queues: { pendingSellers, pendingProducts, openReturns, openTickets, toFulfil },
    daily,
    statusBreakdown: statusBreakdown.map((s) => ({ status: s._id, count: s.count })),
    paymentMethods: payMethods.map((p) => ({ method: p._id, count: p.count, amount: p.amount })),
    topProducts,
    topCategories: topCategories.map((c) => ({ name: c._id || "Uncategorised", revenue: c.revenue })),
  });
});

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------
m.get(
  "/users",
  { ...ADMIN, summary: "Search users", query: z.object({ ...zPage, q: z.string().max(100).optional(), role: z.enum(["user", "seller", "admin"]).optional(), status: z.string().max(20).optional() }) },
  async (req, res) => {
    const q = req.valid.query;
    const pg = paginate(q);
    const filter = { status: { $ne: "deleted" } };
    if (q.role) filter.role = q.role;
    if (q.status) filter.status = q.status;
    if (q.q) {
      const rx = new RegExp(escapeRegex(q.q), "i");
      filter.$or = [{ email: rx }, { fullName: rx }, { phone: rx }];
    }
    const [items, total] = await Promise.all([
      User.find(filter).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(),
      User.countDocuments(filter),
    ]);
    send(res, items.map(({ password, ...u }) => u), { meta: pageMeta(pg, total) });
  }
);

m.get("/users/:id", { ...ADMIN, summary: "User detail", params: z.object({ id: zId }) }, async (req, res) => {
  const user = await User.findById(req.valid.params.id).lean();
  if (!user) throw ApiError.notFound("User not found");
  const [orderStats, logins, seller] = await Promise.all([
    Order.aggregate([{ $match: { user: user._id, status: { $in: PAID_STATUSES } } }, { $group: { _id: null, orders: { $sum: 1 }, spend: { $sum: "$pricing.total" } } }]),
    LoginHistory.find({ user: user._id }).sort({ at: -1 }).limit(20).lean(),
    SellerProfile.findOne({ user: user._id }).lean(),
  ]);
  delete user.password;
  send(res, { user, stats: orderStats[0] || { orders: 0, spend: 0 }, logins, seller });
});

m.patch(
  "/users/:id",
  { ...ADMIN, summary: "Change role / status (ban, reactivate)", params: z.object({ id: zId }), body: z.object({ role: z.enum(["user", "seller", "admin"]).optional(), status: z.enum(["active", "banned"]).optional(), reason: z.string().max(300).optional() }) },
  async (req, res) => {
    const { id } = req.valid.params;
    if (String(id) === String(req.user._id)) throw ApiError.badRequest("You cannot change your own role or status");
    const user = await User.findById(id);
    if (!user || user.status === "deleted") throw ApiError.notFound("User not found");
    const before = { role: user.role, status: user.status };
    const { role, status, reason } = req.valid.body;
    if (role === "seller" && !(await SellerProfile.exists({ user: id, kycStatus: "approved" }))) {
      throw ApiError.badRequest("Approve the user's seller application instead");
    }
    if (role) user.role = role;
    if (status) user.status = status;
    await user.save();
    if (before.role === "seller" && role && role !== "seller") {
      await SellerProfile.updateOne({ user: user._id, kycStatus: "approved" }, { kycStatus: "suspended", kycNotes: reason || "Seller role removed by admin" });
      await Product.updateMany({ seller: user._id, status: "published" }, { status: "archived", rejectionReason: "seller_suspended" });
      cache.del("cms:");
    }
    if (status === "banned" || (role && role !== before.role)) await revokeAllSessions(user._id);
    audit(req, "user.update", "User", user._id, { before, after: { role: user.role, status: user.status }, reason });
    send(res, user);
  }
);

m.post("/users/:id/logout", { ...ADMIN, summary: "Force sign-out everywhere", params: z.object({ id: zId }) }, async (req, res) => {
  await revokeAllSessions(req.valid.params.id);
  audit(req, "user.force_logout", "User", req.valid.params.id);
  send(res, null, { message: "User signed out of all devices" });
});

// ---------------------------------------------------------------------------
// Sellers
// ---------------------------------------------------------------------------
m.get("/sellers", { ...ADMIN, summary: "Seller applications & accounts", query: z.object({ ...zPage, status: z.string().max(20).optional() }) }, async (req, res) => {
  const pg = paginate(req.valid.query);
  const filter = req.valid.query.status ? { kycStatus: req.valid.query.status } : {};
  const [items, total] = await Promise.all([
    SellerProfile.find(filter).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).populate("user", "email fullName phone status").lean(),
    SellerProfile.countDocuments(filter),
  ]);
  send(res, items, { meta: pageMeta(pg, total) });
});

m.patch(
  "/sellers/:id",
  {
    ...ADMIN,
    summary: "Approve / reject / suspend seller; set commission",
    params: z.object({ id: zId }),
    body: z.object({
      decision: z.enum(["approve", "reject", "suspend", "reinstate"]).optional(),
      notes: z.string().max(500).optional(),
      commissionRate: z.coerce.number().min(0).max(100).nullable().optional(),
      autoApproveProducts: z.boolean().optional(),
    }),
  },
  async (req, res) => {
    const profile = await SellerProfile.findById(req.valid.params.id);
    if (!profile) throw ApiError.notFound("Seller not found");
    const { decision, notes, commissionRate, autoApproveProducts } = req.valid.body;
    if (commissionRate !== undefined) profile.commissionRate = commissionRate ?? undefined;
    if (autoApproveProducts !== undefined) profile.autoApproveProducts = autoApproveProducts;
    if (decision === "approve" || decision === "reinstate") {
      await setSellerDecision(profile, true, notes);
      // Re-list products that were hidden only because of a suspension
      await Product.updateMany({ seller: profile.user, status: "archived", rejectionReason: "seller_suspended" }, { status: "published", $unset: { rejectionReason: 1 } });
      cache.del("cms:");
    }
    else if (decision === "reject") await setSellerDecision(profile, false, notes);
    else if (decision === "suspend") {
      profile.kycStatus = "suspended";
      profile.kycNotes = notes;
      await Product.updateMany({ seller: profile.user, status: "published" }, { status: "archived", rejectionReason: "seller_suspended" });
      cache.del("cms:");
      notify(profile.user, { title: "Seller account suspended", body: notes, type: "seller" });
    }
    await profile.save();
    audit(req, `seller.${decision || "update"}`, "SellerProfile", profile._id, req.valid.body);
    send(res, profile);
  }
);

// ---------------------------------------------------------------------------
// Products moderation
// ---------------------------------------------------------------------------
m.get(
  "/products",
  { ...ADMIN, summary: "All products", query: z.object({ ...zPage, status: z.string().max(20).optional(), q: z.string().max(100).optional(), seller: zId.optional() }) },
  async (req, res) => {
    const q = req.valid.query;
    const pg = paginate(q);
    const filter = {};
    if (q.status) filter.status = q.status;
    if (q.seller) filter.seller = q.seller;
    if (q.q) filter.name = new RegExp(escapeRegex(q.q), "i");
    const [items, total] = await Promise.all([
      Product.find(filter).sort({ updatedAt: -1 }).skip(pg.skip).limit(pg.limit).populate("category", "name").populate("seller", "fullName email").lean(),
      Product.countDocuments(filter),
    ]);
    send(res, items, { meta: pageMeta(pg, total) });
  }
);

m.patch(
  "/products/:id",
  { ...ADMIN, summary: "Approve / reject / feature / archive", params: z.object({ id: zId }), body: z.object({ action: z.enum(["approve", "reject", "feature", "unfeature", "archive"]), reason: z.string().max(500).optional() }) },
  async (req, res) => {
    const product = await Product.findById(req.valid.params.id);
    if (!product) throw ApiError.notFound("Product not found");
    const { action, reason } = req.valid.body;
    if (action === "approve") {
      product.status = "published";
      product.publishedAt ||= new Date();
      product.rejectionReason = undefined;
      notify(product.seller, { title: "Product approved", body: product.name, link: "/seller/products", type: "product" });
    } else if (action === "reject") {
      if (!reason) throw ApiError.badRequest("A reason is required to reject");
      product.status = "rejected";
      product.rejectionReason = reason;
      notify(product.seller, { title: "Product needs changes", body: `${product.name}: ${reason}`, link: "/seller/products", type: "product" });
    } else if (action === "feature") product.isFeatured = true;
    else if (action === "unfeature") product.isFeatured = false;
    else if (action === "archive") product.status = "archived";
    await product.save();
    cache.del("cms:");
    audit(req, `product.${action}`, "Product", product._id, { reason });
    send(res, product);
  }
);

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------
const categoryBody = z.object({
  name: z.string().trim().min(2).max(80),
  parent: zId.nullable().optional(),
  description: z.string().max(1000).optional(),
  image: z.string().url().max(1000).nullable().optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.coerce.number().int().optional(),
  returnable: z.boolean().optional(),
  returnWindowDays: z.coerce.number().int().min(0).max(60).optional(),
  commissionRate: z.coerce.number().min(0).max(100).nullable().optional(),
  attributes: z.array(z.object({ name: z.string().max(30), values: z.array(z.string().max(40)).max(50) })).max(10).optional(),
  seo: z.object({ title: z.string().max(70).optional(), description: z.string().max(160).optional() }).optional(),
});

m.get("/categories", { ...ADMIN, summary: "All categories (flat)" }, async (_req, res) => {
  const cats = await Category.find().sort({ sortOrder: 1, name: 1 }).lean();
  const counts = await Product.aggregate([{ $group: { _id: "$category", n: { $sum: 1 } } }]);
  const byId = new Map(counts.map((c) => [String(c._id), c.n]));
  send(res, cats.map((c) => ({ ...c, productCount: byId.get(String(c._id)) || 0 })));
});

m.post("/categories", { ...ADMIN, summary: "Create category", body: categoryBody }, async (req, res) => {
  const c = await Category.create({ ...req.valid.body, slug: await uniqueSlug(Category, req.valid.body.name) });
  cache.del("categories:");
  audit(req, "category.create", "Category", c._id, req.valid.body);
  send(res, c, { status: 201 });
});

m.put("/categories/:id", { ...ADMIN, summary: "Update category", params: z.object({ id: zId }), body: categoryBody.partial() }, async (req, res) => {
  if (req.valid.body.parent && req.valid.body.parent === req.valid.params.id) throw ApiError.badRequest("A category cannot be its own parent");
  const c = await Category.findByIdAndUpdate(req.valid.params.id, req.valid.body, { returnDocument: "after", runValidators: true });
  if (!c) throw ApiError.notFound("Category not found");
  cache.del("categories:");
  cache.del("cms:");
  audit(req, "category.update", "Category", c._id, req.valid.body);
  send(res, c);
});

m.delete("/categories/:id", { ...ADMIN, summary: "Delete empty category", params: z.object({ id: zId }) }, async (req, res) => {
  const id = req.valid.params.id;
  if (await Product.exists({ category: id })) throw ApiError.badRequest("Category has products. Move them or deactivate the category instead.");
  if (await Category.exists({ parent: id })) throw ApiError.badRequest("Category has sub-categories");
  await Category.deleteOne({ _id: id });
  cache.del("categories:");
  audit(req, "category.delete", "Category", id);
  send(res, null, { message: "Category deleted" });
});

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------
const orderQuery = z.object({ ...zPage, ...dateRange.shape, status: z.string().max(30).optional(), q: z.string().max(100).optional(), payment: z.string().max(20).optional(), itemStatus: z.string().max(60).optional() });
async function orderFilter(q) {
  const filter = { ...rangeFilter(q) };
  if (q.status) filter.status = q.status;
  if (q.payment) filter["payment.method"] = q.payment;
  if (q.itemStatus) filter["items.status"] = { $in: q.itemStatus.split(",") };
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), "i");
    const users = await User.find({ $or: [{ email: rx }, { fullName: rx }] }).select("_id").limit(50).lean();
    filter.$or = [{ orderNumber: rx }, { user: { $in: users.map((u) => u._id) } }];
  }
  return filter;
}

m.get("/orders", { ...ADMIN, summary: "All orders", query: orderQuery }, async (req, res) => {
  const pg = paginate(req.valid.query);
  const filter = await orderFilter(req.valid.query);
  const [items, total] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).populate("user", "fullName email").lean(),
    Order.countDocuments(filter),
  ]);
  send(res, items, { meta: pageMeta(pg, total) });
});

m.get("/orders-export.csv", { ...ADMIN, summary: "Export orders as CSV", query: orderQuery }, async (req, res) => {
  const orders = await Order.find(await orderFilter(req.valid.query)).sort({ createdAt: -1 }).limit(20000).populate("user", "email").lean();
  const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [["orderNumber", "date", "customer", "status", "paymentMethod", "paymentStatus", "items", "subtotal", "discount", "shipping", "tax", "total", "city", "state"].join(",")];
  for (const o of orders) {
    rows.push([o.orderNumber, o.createdAt.toISOString(), o.user?.email, o.status, o.payment.method, o.payment.status, o.items.length, o.pricing.subtotal / 100, o.pricing.discount / 100, o.pricing.shipping / 100, o.pricing.tax / 100, o.pricing.total / 100, o.shippingAddress?.city, o.shippingAddress?.state].map(q).join(","));
  }
  res.setHeader("Content-Disposition", 'attachment; filename="orders.csv"');
  res.type("text/csv").send(rows.join("\n"));
});

m.get("/orders/:id", { ...ADMIN, summary: "Order detail", params: z.object({ id: zId }) }, async (req, res) => {
  const order = await Order.findById(req.valid.params.id).populate("user", "fullName email phone").populate("items.seller", "fullName email").lean();
  if (!order) throw ApiError.notFound("Order not found");
  send(res, { ...order, returns: await ReturnRequest.find({ order: order._id }).lean() });
});

m.patch(
  "/orders/:id/items/:itemId",
  {
    ...ADMIN,
    summary: "Update item status",
    params: z.object({ id: zId, itemId: zId }),
    body: z.object({
      status: z.enum(["packed", "shipped", "out_for_delivery", "delivered", "cancelled"]),
      tracking: z.object({ carrier: z.string().max(60), trackingNumber: z.string().max(60), url: z.string().url().optional() }).optional(),
      note: z.string().max(300).optional(),
    }),
  },
  async (req, res) => {
    const order = await Order.findById(req.valid.params.id);
    const item = order?.items.id(req.valid.params.itemId);
    if (!item) throw ApiError.notFound("Order item not found");
    await updateItemStatus(order, item, req.valid.body.status, req.user, req.valid.body);
    audit(req, "order.item_status", "Order", order._id, { item: item._id, status: req.valid.body.status });
    send(res, order);
  }
);

m.post(
  "/orders/:id/cancel",
  { ...ADMIN, summary: "Cancel items / order", params: z.object({ id: zId }), body: z.object({ itemIds: z.array(zId).optional(), reason: z.string().min(3).max(300) }) },
  async (req, res) => {
    const order = await Order.findById(req.valid.params.id);
    if (!order) throw ApiError.notFound("Order not found");
    const ids = req.valid.body.itemIds?.length ? req.valid.body.itemIds : order.items.filter((i) => ["pending", "confirmed", "packed"].includes(i.status)).map((i) => i._id);
    await cancelItems(order, ids, req.user, req.valid.body.reason);
    audit(req, "order.cancel", "Order", order._id, req.valid.body);
    send(res, order);
  }
);

m.post(
  "/orders/:id/refund",
  { ...ADMIN, summary: "Goodwill / manual refund", params: z.object({ id: zId }), body: z.object({ amount: zMoney.refine((v) => v > 0), reason: z.string().min(3).max(300), to: z.enum(["source", "wallet"]).default("wallet") }) },
  async (req, res) => {
    const order = await Order.findById(req.valid.params.id);
    if (!order) throw ApiError.notFound("Order not found");
    const refunded = order.payment.refunds.reduce((s, r) => s + r.amount, 0);
    const paid = ["paid", "partially_refunded"].includes(order.payment.status) ? order.pricing.total : 0;
    if (req.valid.body.amount > paid - refunded) throw ApiError.badRequest("Amount exceeds the refundable balance");
    await refund(order, req.valid.body.amount, req.valid.body);
    audit(req, "order.refund", "Order", order._id, req.valid.body);
    send(res, order, { message: "Refund issued" });
  }
);

// ---------------------------------------------------------------------------
// Coupons & banners
// ---------------------------------------------------------------------------
const couponBody = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,30}$/, "3–30 letters, digits, - or _"),
  description: z.string().max(200).optional(),
  type: z.enum(["percent", "flat"]),
  value: z.coerce.number().int().min(1),
  maxDiscount: zMoney.nullable().optional(),
  minOrderValue: zMoney.optional(),
  startsAt: z.coerce.date().nullable().optional(),
  expiresAt: z.coerce.date().nullable().optional(),
  usageLimit: z.coerce.number().int().min(1).nullable().optional(),
  perUserLimit: z.coerce.number().int().min(0).optional(),
  firstOrderOnly: z.boolean().optional(),
  categories: z.array(zId).optional(),
  isActive: z.boolean().optional(),
});
const checkCoupon = (b) => {
  if (b.type === "percent" && b.value > 100) throw ApiError.unprocessable("Percent coupons must be 1–100");
  if (b.startsAt && b.expiresAt && b.expiresAt <= b.startsAt) throw ApiError.unprocessable("Expiry must be after start");
};

m.get("/coupons", { ...ADMIN, summary: "Coupons" }, async (_req, res) => send(res, await Coupon.find().sort({ createdAt: -1 }).lean()));
m.post("/coupons", { ...ADMIN, summary: "Create coupon", body: couponBody }, async (req, res) => {
  checkCoupon(req.valid.body);
  const c = await Coupon.create(req.valid.body);
  audit(req, "coupon.create", "Coupon", c._id, req.valid.body);
  send(res, c, { status: 201 });
});
m.put("/coupons/:id", { ...ADMIN, summary: "Update coupon", params: z.object({ id: zId }), body: couponBody.partial() }, async (req, res) => {
  const existing = await Coupon.findById(req.valid.params.id).lean();
  if (!existing) throw ApiError.notFound("Coupon not found");
  checkCoupon({ ...existing, ...req.valid.body }); // validate the merged result, not just the patch
  const c = await Coupon.findByIdAndUpdate(req.valid.params.id, req.valid.body, { returnDocument: "after", runValidators: true });
  audit(req, "coupon.update", "Coupon", c._id, req.valid.body);
  send(res, c);
});
m.delete("/coupons/:id", { ...ADMIN, summary: "Delete coupon", params: z.object({ id: zId }) }, async (req, res) => {
  await Coupon.deleteOne({ _id: req.valid.params.id });
  audit(req, "coupon.delete", "Coupon", req.valid.params.id);
  send(res, null);
});

const bannerBody = z.object({
  title: z.string().trim().min(2).max(120),
  subtitle: z.string().max(240).optional(),
  image: z.string().url().max(1000),
  link: z.string().max(500).optional(),
  cta: z.string().max(40).optional(),
  placement: z.enum(["hero", "offer", "sidebar"]).default("hero"),
  sortOrder: z.coerce.number().int().optional(),
  isActive: z.boolean().optional(),
  startsAt: z.coerce.date().nullable().optional(),
  endsAt: z.coerce.date().nullable().optional(),
});
m.get("/banners", { ...ADMIN, summary: "Banners" }, async (_req, res) => send(res, await Banner.find().sort({ placement: 1, sortOrder: 1 }).lean()));
m.post("/banners", { ...ADMIN, summary: "Create banner", body: bannerBody }, async (req, res) => {
  const b = await Banner.create(req.valid.body);
  cache.del("cms:");
  send(res, b, { status: 201 });
});
m.put("/banners/:id", { ...ADMIN, summary: "Update banner", params: z.object({ id: zId }), body: bannerBody.partial() }, async (req, res) => {
  const b = await Banner.findByIdAndUpdate(req.valid.params.id, req.valid.body, { returnDocument: "after" });
  if (!b) throw ApiError.notFound("Banner not found");
  cache.del("cms:");
  send(res, b);
});
m.delete("/banners/:id", { ...ADMIN, summary: "Delete banner", params: z.object({ id: zId }) }, async (req, res) => {
  await Banner.deleteOne({ _id: req.valid.params.id });
  cache.del("cms:");
  send(res, null);
});

// ---------------------------------------------------------------------------
// Reviews, returns, tickets
// ---------------------------------------------------------------------------
m.get("/reviews", { ...ADMIN, summary: "Review moderation queue", query: z.object({ ...zPage, status: z.enum(["published", "hidden"]).optional(), reported: z.enum(["true"]).optional() }) }, async (req, res) => {
  const pg = paginate(req.valid.query);
  const filter = {};
  if (req.valid.query.status) filter.status = req.valid.query.status;
  if (req.valid.query.reported) filter.reports = { $gt: 0 };
  const [items, total] = await Promise.all([
    Review.find(filter).sort({ reports: -1, createdAt: -1 }).skip(pg.skip).limit(pg.limit).populate("product", "name slug").populate("user", "fullName email").lean(),
    Review.countDocuments(filter),
  ]);
  send(res, items, { meta: pageMeta(pg, total) });
});

m.patch("/reviews/:id", { ...ADMIN, summary: "Hide / publish review", params: z.object({ id: zId }), body: z.object({ status: z.enum(["published", "hidden"]) }) }, async (req, res) => {
  const r = await Review.findByIdAndUpdate(req.valid.params.id, { status: req.valid.body.status, ...(req.valid.body.status === "published" && { reports: 0 }) }, { returnDocument: "after" });
  if (!r) throw ApiError.notFound("Review not found");
  await recomputeRating(r.product);
  audit(req, `review.${req.valid.body.status}`, "Review", r._id);
  send(res, r);
});

m.get("/returns", { ...ADMIN, summary: "All returns", query: z.object({ status: z.string().max(20).optional() }) }, async (req, res) => {
  const filter = req.valid.query.status ? { status: req.valid.query.status } : {};
  send(res, await ReturnRequest.find(filter).sort({ createdAt: -1 }).limit(300).populate("order", "orderNumber items").populate("user", "fullName email").lean());
});

m.patch("/returns/:id", { ...ADMIN, summary: "Decide a return", params: z.object({ id: zId }), body: z.object({ action: z.enum(["approve", "reject", "receive"]), note: z.string().max(300).optional() }) }, async (req, res) => {
  const rr = await ReturnRequest.findById(req.valid.params.id);
  if (!rr) throw ApiError.notFound("Return not found");
  await processReturn(rr, req.valid.body.action, req.user, req.valid.body.note);
  audit(req, `return.${req.valid.body.action}`, "ReturnRequest", rr._id);
  send(res, rr);
});

m.get("/tickets", { ...ADMIN, summary: "Support tickets", query: z.object({ status: z.string().max(20).optional() }) }, async (req, res) => {
  const filter = req.valid.query.status ? { status: req.valid.query.status } : {};
  send(res, await SupportTicket.find(filter).sort({ createdAt: -1 }).limit(300).lean());
});

m.patch(
  "/tickets/:id",
  { ...ADMIN, summary: "Reply / change status", params: z.object({ id: zId }), body: z.object({ status: z.enum(["open", "pending", "resolved", "closed"]).optional(), reply: z.string().trim().max(5000).optional() }) },
  async (req, res) => {
    const t = await SupportTicket.findById(req.valid.params.id);
    if (!t) throw ApiError.notFound("Ticket not found");
    if (req.valid.body.reply) {
      t.replies.push({ by: req.user._id, staff: true, text: req.valid.body.reply });
      mail(t.email, templates.ticketReply(t, req.valid.body.reply));
      if (t.user) notify(t.user, { title: "Support replied", body: t.subject, link: "/account/support", type: "support" });
    }
    if (req.valid.body.status) t.status = req.valid.body.status;
    await t.save();
    send(res, t);
  }
);

// ---------------------------------------------------------------------------
// Payouts
// ---------------------------------------------------------------------------
m.get("/payouts/pending", { ...ADMIN, summary: "Available seller balances" }, async (_req, res) => {
  await LedgerEntry.updateMany({ status: "pending", availableAt: { $lte: new Date() } }, { status: "available" });
  const rows = await LedgerEntry.aggregate([
    { $match: { status: "available" } },
    { $group: { _id: "$seller", amount: { $sum: "$amount" }, entries: { $sum: 1 } } },
    { $match: { amount: { $gt: 0 } } },
    { $lookup: { from: "sellerprofiles", localField: "_id", foreignField: "user", as: "p", pipeline: [{ $project: { storeName: 1, bank: { accountHolder: 1, accountLast4: 1, ifsc: 1, bankName: 1 } } }] } },
    { $project: { seller: "$_id", _id: 0, amount: 1, entries: 1, store: { $first: "$p" } } },
    { $sort: { amount: -1 } },
  ]);
  send(res, rows);
});

m.get("/payouts", { ...ADMIN, summary: "Payout history" }, async (_req, res) => {
  send(res, await Payout.find().sort({ createdAt: -1 }).limit(300).populate("seller", "fullName email").lean());
});

m.post(
  "/payouts",
  { ...ADMIN, summary: "Record a payout (settles all available balance)", body: z.object({ sellerId: zId, reference: z.string().trim().min(3).max(100), note: z.string().max(300).optional() }) },
  async (req, res) => {
    const sellerId = new mongoose.Types.ObjectId(req.valid.body.sellerId);
    const entries = await LedgerEntry.find({ seller: sellerId, status: "available" }).select("_id amount").lean();
    const amount = entries.reduce((s, e) => s + e.amount, 0);
    if (amount <= 0) throw ApiError.badRequest("Nothing to pay out");
    const payout = await Payout.create({ seller: sellerId, amount, status: "paid", reference: req.valid.body.reference, note: req.valid.body.note, entryCount: entries.length, createdBy: req.user._id, paidAt: new Date() });
    await LedgerEntry.updateMany({ _id: { $in: entries.map((e) => e._id) }, status: "available" }, { status: "paid", payout: payout._id });
    notify(sellerId, { title: "Payout sent", body: `₹${(amount / 100).toFixed(2)} · ref ${payout.reference}`, link: "/seller/earnings", type: "payout" });
    audit(req, "payout.create", "Payout", payout._id, { amount, sellerId });
    send(res, payout, { status: 201 });
  }
);

// ---------------------------------------------------------------------------
// Reports, audit, subscribers
// ---------------------------------------------------------------------------
m.get("/reports/gst", { ...ADMIN, summary: "GST summary by rate and state", query: dateRange }, async (req, res) => {
  const rows = await Order.aggregate([
    { $match: { status: { $in: PAID_STATUSES }, ...rangeFilter(req.valid.query) } },
    { $unwind: "$items" },
    { $match: { "items.status": { $nin: ["cancelled", "refunded"] } } },
    {
      $group: {
        _id: { rate: "$items.taxRate", state: "$shippingAddress.state" },
        taxable: { $sum: { $subtract: [{ $subtract: ["$items.lineTotal", "$items.discount"] }, "$items.taxAmount"] } },
        tax: { $sum: "$items.taxAmount" },
        items: { $sum: "$items.qty" },
      },
    },
    { $project: { _id: 0, rate: "$_id.rate", state: "$_id.state", taxable: 1, tax: 1, items: 1 } },
    { $sort: { state: 1, rate: 1 } },
  ]);
  send(res, rows);
});

m.get("/audit", { ...ADMIN, summary: "Audit log", query: z.object({ ...zPage, action: z.string().max(60).optional(), actor: zId.optional() }) }, async (req, res) => {
  const pg = paginate(req.valid.query);
  const filter = {};
  if (req.valid.query.action) filter.action = new RegExp(`^${escapeRegex(req.valid.query.action)}`);
  if (req.valid.query.actor) filter.actor = req.valid.query.actor;
  const [items, total] = await Promise.all([
    AuditLog.find(filter).sort({ at: -1 }).skip(pg.skip).limit(pg.limit).populate("actor", "fullName email").lean(),
    AuditLog.countDocuments(filter),
  ]);
  send(res, items, { meta: pageMeta(pg, total) });
});

m.get("/subscribers", { ...ADMIN, summary: "Newsletter subscribers", query: z.object(zPage) }, async (req, res) => {
  const pg = paginate(req.valid.query);
  const [items, total] = await Promise.all([
    Subscriber.find({ status: "subscribed" }).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(),
    Subscriber.countDocuments({ status: "subscribed" }),
  ]);
  send(res, items, { meta: pageMeta(pg, total) });
});
