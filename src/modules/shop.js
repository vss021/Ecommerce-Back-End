import { z } from "zod";
import { env } from "../config/env.js";
import { ApiError } from "../lib/errors.js";
import { module, zId, zPage, zImage } from "../lib/router.js";
import { pageMeta, paginate, send } from "../lib/util.js";
import {
  User,
  Address,
  Cart,
  Product,
  WishlistItem,
  Order,
  ReturnRequest,
  WalletTransaction,
  Notification,
  Review,
  LoginHistory,
} from "../models/index.js";
import { buildQuote, placeOrder, cancelItems } from "../services/commerce.js";
import { streamInvoice } from "../services/invoice.js";
import { signUpload, destroyImages } from "../services/platform.js";
import { revokeAllSessions, clearAuthCookies } from "../services/session.js";
import { writeLimiter } from "../middlewares/security.js";
import { CARD_FIELDS, attachStores } from "./catalog.js";

const m = module("/api/v1", "Shopper");
export default m;

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------
m.patch(
  "/users/me",
  {
    auth: true,
    summary: "Update my profile",
    body: z.object({
      fullName: z.string().trim().min(2).max(100).optional(),
      phone: z.string().trim().regex(/^\+?[0-9 ]{10,15}$/).optional(),
      gender: z.enum(["male", "female", "other", "prefer_not_to_say"]).optional(),
      dateOfBirth: z.coerce.date().optional(),
      avatar: zImage.nullable().optional(),
      marketingOptIn: z.boolean().optional(),
      preferredLanguage: z.enum(["en", "hi"]).optional(),
    }),
  },
  async (req, res) => {
    const body = req.valid.body;
    if (body.avatar !== undefined && req.user.avatar?.publicId && req.user.avatar.publicId !== body.avatar?.publicId) {
      destroyImages([req.user.avatar.publicId]);
    }
    const user = await User.findByIdAndUpdate(req.user._id, { $set: body }, { returnDocument: "after", runValidators: true });
    send(res, { user }, { message: "Profile updated" });
  }
);

m.get("/uploads/signature", { auth: true, summary: "Signed direct-upload params for Cloudinary", query: z.object({ folder: z.string().max(30) }) }, (req, res) => {
  const folder = req.valid.query.folder;
  if (folder === "products" && !["seller", "admin"].includes(req.user.role)) throw ApiError.forbidden();
  if (["banners", "categories"].includes(folder) && req.user.role !== "admin") throw ApiError.forbidden();
  send(res, signUpload(req.user, folder));
});

/** DPDP / GDPR: download everything we hold about you. */
m.get("/users/me/export", { auth: true, summary: "Export my data (JSON)" }, async (req, res) => {
  const uid = req.user._id;
  const [user, addresses, orders, reviews, wishlist, wallet, logins] = await Promise.all([
    User.findById(uid).lean(),
    Address.find({ user: uid }).lean(),
    Order.find({ user: uid }).lean(),
    Review.find({ user: uid }).lean(),
    WishlistItem.find({ user: uid }).lean(),
    WalletTransaction.find({ user: uid }).lean(),
    LoginHistory.find({ user: uid }).lean(),
  ]);
  delete user.password;
  res.setHeader("Content-Disposition", `attachment; filename="my-data-${uid}.json"`);
  res.json({ exportedAt: new Date(), user, addresses, orders, reviews, wishlist, walletTransactions: wallet, loginHistory: logins });
});

/** Account deletion = anonymisation (orders must be kept for tax law). */
m.delete("/users/me", { auth: true, summary: "Delete my account", body: z.object({ confirm: z.literal("DELETE") }) }, async (req, res) => {
  const open = await Order.exists({ user: req.user._id, status: { $in: ["pending_payment", "confirmed", "processing", "shipped", "delivered"] } });
  if (open) throw ApiError.badRequest("You have orders in progress or still within the return window. Please try again once they are completed.", { code: "OPEN_ORDERS" });
  if (req.user.role === "seller") throw ApiError.badRequest("Seller accounts must be closed by contacting support");
  const uid = req.user._id;
  await Promise.all([
    Address.deleteMany({ user: uid }),
    Cart.deleteOne({ user: uid }),
    WishlistItem.deleteMany({ user: uid }),
    Notification.deleteMany({ user: uid }),
  ]);
  await User.updateOne(
    { _id: uid },
    {
      $set: { email: `deleted-${uid}@deleted.invalid`, fullName: "Deleted user", status: "deleted", deletedAt: new Date(), marketingOptIn: false },
      $unset: { phone: 1, avatar: 1, password: 1, googleId: 1, dateOfBirth: 1, gender: 1 },
    }
  );
  await revokeAllSessions(uid);
  clearAuthCookies(res);
  send(res, null, { message: "Your account has been deleted" });
});

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------
const addressBody = z.object({
  fullName: z.string().trim().min(2).max(100),
  phone: z.string().trim().regex(/^\+?[0-9 ]{10,15}$/, "Enter a valid phone number"),
  line1: z.string().trim().min(3).max(200),
  line2: z.string().trim().max(200).optional(),
  landmark: z.string().trim().max(100).optional(),
  city: z.string().trim().min(2).max(80),
  state: z.string().trim().min(2).max(80),
  postalCode: z.string().trim().regex(/^[1-9]\d{5}$/, "Enter a valid 6-digit pincode"),
  country: z.string().trim().max(60).optional(),
  type: z.enum(["home", "work", "other"]).optional(),
  isDefault: z.boolean().optional(),
});

async function setDefault(userId, addressId) {
  await Address.updateMany({ user: userId, _id: { $ne: addressId } }, { isDefault: false });
}

m.get("/addresses", { auth: true, summary: "My addresses" }, async (req, res) => {
  send(res, await Address.find({ user: req.user._id }).sort({ isDefault: -1, updatedAt: -1 }).lean());
});

m.post("/addresses", { auth: true, summary: "Add address", body: addressBody }, async (req, res) => {
  if ((await Address.countDocuments({ user: req.user._id })) >= 20) throw ApiError.badRequest("You can save up to 20 addresses");
  const first = !(await Address.exists({ user: req.user._id }));
  const a = await Address.create({ ...req.valid.body, user: req.user._id, isDefault: first || req.valid.body.isDefault });
  if (a.isDefault) await setDefault(req.user._id, a._id);
  send(res, a, { status: 201 });
});

m.put("/addresses/:id", { auth: true, summary: "Update address", params: z.object({ id: zId }), body: addressBody.partial() }, async (req, res) => {
  const a = await Address.findOneAndUpdate({ _id: req.valid.params.id, user: req.user._id }, req.valid.body, { returnDocument: "after", runValidators: true });
  if (!a) throw ApiError.notFound("Address not found");
  if (a.isDefault) await setDefault(req.user._id, a._id);
  send(res, a);
});

m.delete("/addresses/:id", { auth: true, summary: "Delete address", params: z.object({ id: zId }) }, async (req, res) => {
  const a = await Address.findOneAndDelete({ _id: req.valid.params.id, user: req.user._id });
  if (!a) throw ApiError.notFound("Address not found");
  if (a.isDefault) {
    const next = await Address.findOne({ user: req.user._id }).sort({ updatedAt: -1 });
    if (next) await Address.updateOne({ _id: next._id }, { isDefault: true });
  }
  send(res, null, { message: "Address deleted" });
});

// ---------------------------------------------------------------------------
// Cart
// ---------------------------------------------------------------------------
async function cartResponse(userId, opts = {}) {
  const [cart, quote] = await Promise.all([Cart.findOne({ user: userId }).lean(), buildQuote(userId, opts)]);
  return { items: cart?.items || [], couponCode: cart?.couponCode || null, ...quote };
}

m.get("/cart", { auth: true, summary: "My cart with live prices, stock issues and totals" }, async (req, res) => {
  send(res, await cartResponse(req.user._id));
});

m.post(
  "/cart/items",
  { auth: true, summary: "Add to cart", body: z.object({ productId: zId, variantId: zId, qty: z.coerce.number().int().min(1).max(10).default(1) }) },
  async (req, res) => {
    const { productId, variantId, qty } = req.valid.body;
    const product = await Product.findOne({ _id: productId, status: "published" }).select("variants seller").lean();
    const variant = product?.variants.find((v) => String(v._id) === variantId && v.isActive !== false);
    if (!variant) throw ApiError.notFound("Product not available");
    if (String(product.seller) === String(req.user._id)) throw ApiError.badRequest("You cannot buy your own product");
    const cart = (await Cart.findOne({ user: req.user._id })) || new Cart({ user: req.user._id, items: [] });
    const line = cart.items.find((i) => String(i.product) === productId && String(i.variant) === variantId);
    const newQty = Math.min(10, (line?.qty || 0) + qty);
    if (newQty > variant.stock) {
      throw ApiError.conflict(variant.stock ? `Only ${variant.stock} left in stock` : "Out of stock", { code: "OUT_OF_STOCK" });
    }
    if (line) line.qty = newQty;
    else {
      if (cart.items.length >= 50) throw ApiError.badRequest("Your cart is full");
      cart.items.push({ product: productId, variant: variantId, qty: newQty });
    }
    cart.remindedAt = undefined;
    await cart.save();
    send(res, await cartResponse(req.user._id), { message: "Added to cart" });
  }
);

m.patch(
  "/cart/items/:itemId",
  { auth: true, summary: "Change quantity", params: z.object({ itemId: zId }), body: z.object({ qty: z.coerce.number().int().min(1).max(10) }) },
  async (req, res) => {
    const cart = await Cart.findOne({ user: req.user._id });
    const line = cart?.items.id(req.valid.params.itemId);
    if (!line) throw ApiError.notFound("Item not in cart");
    const product = await Product.findById(line.product).select("variants").lean();
    const variant = product?.variants.find((v) => String(v._id) === String(line.variant));
    if (variant && req.valid.body.qty > variant.stock) {
      throw ApiError.conflict(`Only ${variant.stock} left in stock`, { code: "OUT_OF_STOCK" });
    }
    line.qty = req.valid.body.qty;
    await cart.save();
    send(res, await cartResponse(req.user._id));
  }
);

m.delete("/cart/items/:itemId", { auth: true, summary: "Remove from cart", params: z.object({ itemId: zId }) }, async (req, res) => {
  await Cart.updateOne({ user: req.user._id }, { $pull: { items: { _id: req.valid.params.itemId } } });
  send(res, await cartResponse(req.user._id));
});

m.delete("/cart", { auth: true, summary: "Empty cart" }, async (req, res) => {
  await Cart.updateOne({ user: req.user._id }, { $set: { items: [], couponCode: null } });
  send(res, await cartResponse(req.user._id));
});

m.post("/cart/coupon", { auth: true, summary: "Apply coupon", body: z.object({ code: z.string().trim().min(2).max(30) }) }, async (req, res) => {
  const code = req.valid.body.code.toUpperCase();
  const quote = await buildQuote(req.user._id, { couponCode: code });
  if (quote.coupon?.error) throw ApiError.badRequest(quote.coupon.error, { code: "COUPON_INVALID" });
  await Cart.updateOne({ user: req.user._id }, { couponCode: code });
  send(res, await cartResponse(req.user._id), { message: `Coupon ${code} applied` });
});

m.delete("/cart/coupon", { auth: true, summary: "Remove coupon" }, async (req, res) => {
  await Cart.updateOne({ user: req.user._id }, { $unset: { couponCode: 1 } });
  send(res, await cartResponse(req.user._id));
});

// ---------------------------------------------------------------------------
// Wishlist
// ---------------------------------------------------------------------------
m.get("/wishlist", { auth: true, summary: "My wishlist" }, async (req, res) => {
  const items = await WishlistItem.find({ user: req.user._id }).sort({ createdAt: -1 }).lean();
  const products = await Product.find({ _id: { $in: items.map((i) => i.product) }, status: "published" }).select(CARD_FIELDS).lean();
  const byId = new Map((await attachStores(products)).map((p) => [String(p._id), p]));
  send(res, items.map((i) => ({ ...i, product: byId.get(String(i.product)) })).filter((i) => i.product));
});

m.get("/wishlist/ids", { auth: true, summary: "Product ids in my wishlist" }, async (req, res) => {
  send(res, (await WishlistItem.find({ user: req.user._id }).select("product").lean()).map((w) => w.product));
});

m.post("/wishlist/:productId", { auth: true, summary: "Toggle wishlist", params: z.object({ productId: zId }) }, async (req, res) => {
  const { productId } = req.valid.params;
  const removed = await WishlistItem.findOneAndDelete({ user: req.user._id, product: productId });
  if (removed) return send(res, { wishlisted: false }, { message: "Removed from wishlist" });
  const p = await Product.findOne({ _id: productId, status: "published" }).select("priceMin").lean();
  if (!p) throw ApiError.notFound("Product not found");
  await WishlistItem.create({ user: req.user._id, product: productId, priceAtAdd: p.priceMin });
  send(res, { wishlisted: true }, { message: "Saved to wishlist" });
});

// ---------------------------------------------------------------------------
// Checkout & orders
// ---------------------------------------------------------------------------
const checkoutOpts = z.object({
  couponCode: z.string().trim().max(30).optional(),
  paymentMethod: z.enum(["online", "cod"]).default("online"),
  useWallet: z.boolean().optional(),
});

m.post("/checkout/quote", { auth: true, summary: "Price breakdown for checkout", body: checkoutOpts }, async (req, res) => {
  send(res, await buildQuote(req.user._id, req.valid.body));
});

m.post(
  "/orders",
  {
    auth: true,
    summary: "Place order from cart",
    middleware: [writeLimiter],
    body: checkoutOpts.extend({
      addressId: zId,
      notes: z.string().trim().max(500).optional(),
      gift: z.object({ wrap: z.boolean().optional(), message: z.string().trim().max(300).optional() }).optional(),
    }),
  },
  async (req, res) => {
    const { addressId, ...rest } = req.valid.body;
    const address = await Address.findOne({ _id: addressId, user: req.user._id }).lean();
    if (!address) throw ApiError.badRequest("Choose a delivery address", { code: "ADDRESS_REQUIRED" });
    const order = await placeOrder(req.user, { ...rest, address }, req);
    send(res, order, { status: 201, message: order.status === "confirmed" ? "Order placed" : "Complete payment to confirm your order" });
  }
);

m.get(
  "/orders",
  { auth: true, summary: "My orders", query: z.object({ ...zPage, status: z.string().max(30).optional() }) },
  async (req, res) => {
    const pg = paginate(req.valid.query);
    const filter = { user: req.user._id, ...(req.valid.query.status && { status: req.valid.query.status }) };
    const [items, total] = await Promise.all([
      Order.find(filter).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(),
      Order.countDocuments(filter),
    ]);
    send(res, items, { meta: pageMeta(pg, total) });
  }
);

async function myOrder(req) {
  const order = await Order.findOne({ _id: req.valid.params.id, user: req.user._id });
  if (!order) throw ApiError.notFound("Order not found");
  return order;
}

m.get("/orders/:id", { auth: true, summary: "Order detail", params: z.object({ id: zId }) }, async (req, res) => {
  const order = await myOrder(req);
  const returns = await ReturnRequest.find({ order: order._id }).lean();
  send(res, { ...order.toObject(), returns });
});

m.post(
  "/orders/:id/cancel",
  {
    auth: true,
    summary: "Cancel the order or specific items",
    params: z.object({ id: zId }),
    body: z.object({ itemIds: z.array(zId).max(50).optional(), reason: z.string().trim().max(300).default("Cancelled by customer") }),
  },
  async (req, res) => {
    const order = await myOrder(req);
    const ids = req.valid.body.itemIds?.length ? req.valid.body.itemIds : order.items.filter((i) => i.status !== "cancelled").map((i) => i._id);
    await cancelItems(order, ids, req.user, req.valid.body.reason);
    send(res, order, { message: "Cancellation successful" });
  }
);

m.get("/orders/:id/invoice", { auth: true, summary: "GST invoice (PDF)", params: z.object({ id: zId }) }, async (req, res) => {
  const order = await myOrder(req);
  if (!order.invoiceNumber) throw ApiError.badRequest("Invoice is available once the order is confirmed");
  await streamInvoice(order, res);
});

// ---------------------------------------------------------------------------
// Returns
// ---------------------------------------------------------------------------
m.post(
  "/returns",
  {
    auth: true,
    summary: "Request a return / refund for a delivered item",
    body: z.object({
      orderId: zId,
      itemId: zId,
      reason: z.enum(["damaged", "defective", "wrong_item", "not_as_described", "size_issue", "changed_mind", "other"]),
      comment: z.string().trim().max(1000).optional(),
      images: z.array(zImage).max(5).optional(),
      refundTo: z.enum(["source", "wallet"]).default("source"),
    }),
  },
  async (req, res) => {
    const { orderId, itemId, ...rest } = req.valid.body;
    const order = await Order.findOne({ _id: orderId, user: req.user._id });
    const item = order?.items.id(itemId);
    if (!item) throw ApiError.notFound("Order item not found");
    if (item.status !== "delivered") throw ApiError.badRequest("Only delivered items can be returned");
    if (!item.returnable) throw ApiError.badRequest("This item is not eligible for return");
    if (Date.now() > item.deliveredAt.getTime() + item.returnWindowDays * 86400_000) {
      throw ApiError.badRequest(`The ${item.returnWindowDays}-day return window has closed`, { code: "RETURN_WINDOW_CLOSED" });
    }
    if (await ReturnRequest.exists({ order: orderId, item: itemId, status: { $ne: "rejected" } })) {
      throw ApiError.conflict("A return has already been requested for this item");
    }
    const refundTo = order.payment.method === "cod" ? "wallet" : rest.refundTo;
    const rr = await ReturnRequest.create({
      ...rest,
      refundTo,
      order: orderId,
      item: itemId,
      user: req.user._id,
      seller: item.seller,
      refundAmount: item.lineTotal - item.discount,
      history: [{ status: "requested", by: req.user._id }],
    });
    item.status = "return_requested";
    item.history.push({ status: "return_requested", by: req.user._id, note: rest.reason });
    await order.save();
    send(res, rr, { status: 201, message: "Return requested" });
  }
);

m.get("/returns", { auth: true, summary: "My returns" }, async (req, res) => {
  send(res, await ReturnRequest.find({ user: req.user._id }).sort({ createdAt: -1 }).populate("order", "orderNumber items").lean());
});

// ---------------------------------------------------------------------------
// Wallet & notifications
// ---------------------------------------------------------------------------
m.get("/wallet", { auth: true, summary: "Wallet balance & transactions", query: z.object(zPage) }, async (req, res) => {
  const pg = paginate(req.valid.query);
  const [user, items, total] = await Promise.all([
    User.findById(req.user._id).select("walletBalance").lean(),
    WalletTransaction.find({ user: req.user._id }).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(),
    WalletTransaction.countDocuments({ user: req.user._id }),
  ]);
  send(res, { balance: user.walletBalance, transactions: items }, { meta: pageMeta(pg, total) });
});

m.get("/notifications", { auth: true, summary: "My notifications", query: z.object(zPage) }, async (req, res) => {
  const pg = paginate(req.valid.query);
  const [items, unread] = await Promise.all([
    Notification.find({ user: req.user._id }).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(),
    Notification.countDocuments({ user: req.user._id, readAt: null }),
  ]);
  send(res, { items, unread });
});

m.post("/notifications/read", { auth: true, summary: "Mark notifications read", body: z.object({ ids: z.array(zId).max(100).optional() }) }, async (req, res) => {
  const filter = { user: req.user._id, readAt: null, ...(req.valid.body.ids?.length && { _id: { $in: req.valid.body.ids } }) };
  await Notification.updateMany(filter, { readAt: new Date() });
  send(res, null);
});

// Config the SPA needs (public)
m.get("/config", { summary: "Public storefront configuration" }, (_req, res) => {
  send(res, {
    appName: env.APP_NAME,
    currency: env.CURRENCY,
    paymentProvider: env.PAYMENT_PROVIDER,
    freeShippingThreshold: env.FREE_SHIPPING_THRESHOLD,
    shippingFee: env.SHIPPING_FEE,
    codFee: env.COD_FEE,
    codMaxOrder: env.COD_MAX_ORDER,
    googleLogin: env.googleEnabled,
    uploads: env.cloudinaryEnabled,
    ai: env.aiEnabled,
  });
});
