import mongoose from "mongoose";
import crypto from "node:crypto";
import { env } from "../config/env.js";
import { dbSupportsTransactions } from "../config/db.js";
import { logger } from "../config/logger.js";
import { ApiError } from "../lib/errors.js";
import {
  Cart,
  Product,
  Category,
  Coupon,
  Order,
  User,
  WalletTransaction,
  LedgerEntry,
  SellerProfile,
  nextSeq,
} from "../models/index.js";
import { mail, templates } from "./email.js";
import { notify } from "./platform.js";
import { payments } from "./payments.js";
import { checkPincode } from "./shipping.js";

// ===========================================================================
// Transactions
// ===========================================================================
/** Runs fn inside a MongoDB transaction when the deployment supports it (replica set / Atlas). */
export async function runAtomic(fn) {
  if (!dbSupportsTransactions()) return fn(null);
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

// ===========================================================================
// Pricing & coupons
// ===========================================================================
function allocate(total, weights) {
  // Largest-remainder allocation so shares always sum exactly to `total`.
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!sum || !total) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const floors = raw.map(Math.floor);
  let rest = total - floors.reduce((a, b) => a + b, 0);
  raw
    .map((r, i) => ({ i, frac: r - floors[i] }))
    .sort((a, b) => b.frac - a.frac)
    .forEach(({ i }) => {
      if (rest > 0) {
        floors[i] += 1;
        rest -= 1;
      }
    });
  return floors;
}

export async function evaluateCoupon(code, userId, lines) {
  if (!code) return { discount: 0 };
  const coupon = await Coupon.findOne({ code: String(code).toUpperCase().trim(), isActive: true }).lean();
  const fail = (msg) => ({ discount: 0, error: msg });
  if (!coupon) return fail("Coupon not found");
  const now = new Date();
  if (coupon.startsAt && coupon.startsAt > now) return fail("Coupon is not active yet");
  if (coupon.expiresAt && coupon.expiresAt < now) return fail("Coupon has expired");
  if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) return fail("Coupon usage limit reached");

  const countable = { user: userId, "coupon.code": coupon.code, status: { $nin: ["cancelled", "payment_failed"] } };
  if (coupon.perUserLimit && (await Order.countDocuments(countable)) >= coupon.perUserLimit) {
    return fail("You have already used this coupon");
  }
  if (coupon.firstOrderOnly && (await Order.exists({ user: userId, status: { $nin: ["cancelled", "payment_failed"] } }))) {
    return fail("Coupon is valid on your first order only");
  }
  const scoped = coupon.categories?.length ? coupon.categories.map(String) : null;
  const eligible = lines.filter((l) => !scoped || scoped.includes(String(l.categoryId)));
  const eligibleTotal = eligible.reduce((s, l) => s + l.lineTotal, 0);
  if (!eligibleTotal) return fail("Coupon does not apply to items in your cart");
  if (eligibleTotal < (coupon.minOrderValue || 0)) {
    return fail(`Add items worth ₹${((coupon.minOrderValue - eligibleTotal) / 100).toFixed(0)} more to use this coupon`);
  }
  let discount = coupon.type === "percent" ? Math.floor((eligibleTotal * coupon.value) / 100) : coupon.value;
  if (coupon.maxDiscount) discount = Math.min(discount, coupon.maxDiscount);
  discount = Math.min(discount, eligibleTotal);
  return { discount, coupon, eligibleKeys: new Set(eligible.map((l) => l.key)) };
}

/**
 * Re-prices the cart from the database (never trusts client prices) and reports any line issues.
 * Returns { lines, issues, pricing, coupon, payable, walletUsed }.
 */
export async function buildQuote(userId, { couponCode, paymentMethod = "online", useWallet = false } = {}) {
  const cart = await Cart.findOne({ user: userId }).lean();
  const items = cart?.items || [];
  const products = await Product.find({ _id: { $in: items.map((i) => i.product) } }).lean();
  const byId = new Map(products.map((p) => [String(p._id), p]));
  const categories = await Category.find({ _id: { $in: products.map((p) => p.category) } }).lean();
  const catById = new Map(categories.map((c) => [String(c._id), c]));
  const profiles = await SellerProfile.find({ user: { $in: products.map((p) => p.seller) } }).select("user commissionRate").lean();
  const sellerRate = new Map(profiles.map((sp) => [String(sp.user), sp.commissionRate]));

  const lines = [];
  const issues = [];
  for (const item of items) {
    const p = byId.get(String(item.product));
    const v = p?.variants.find((x) => String(x._id) === String(item.variant));
    const key = `${item.product}:${item.variant}`;
    if (!p || p.status !== "published" || !v || v.isActive === false) {
      issues.push({ key, product: item.product, variant: item.variant, name: p?.name, image: p?.images?.[0]?.url, type: "unavailable", message: "This item is no longer available" });
      continue;
    }
    if (v.stock < item.qty) {
      issues.push({
        key,
        product: item.product,
        variant: item.variant,
        name: p.name,
        image: v.images?.[0]?.url || p.images?.[0]?.url,
        type: "insufficient_stock",
        available: v.stock,
        message: v.stock ? `Only ${v.stock} left in stock` : "Out of stock",
      });
      continue;
    }
    const cat = catById.get(String(p.category));
    lines.push({
      key,
      productId: p._id,
      variantId: v._id,
      sellerId: p.seller,
      categoryId: p.category,
      name: p.name,
      slug: p.slug,
      sku: v.sku,
      image: v.images?.[0]?.url || p.images?.[0]?.url,
      attributes: v.attributes,
      qty: item.qty,
      unitPrice: v.price,
      mrp: v.mrp,
      lineTotal: v.price * item.qty,
      taxRate: p.taxRate ?? 18,
      hsnCode: p.hsnCode,
      returnable: cat?.returnable ?? true,
      returnWindowDays: cat?.returnWindowDays ?? 7,
      commissionRate: sellerRate.get(String(p.seller)) ?? cat?.commissionRate ?? env.DEFAULT_COMMISSION_RATE,
    });
  }

  const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  const mrpTotal = lines.reduce((s, l) => s + l.mrp * l.qty, 0);
  const couponResult = await evaluateCoupon(couponCode || cart?.couponCode, userId, lines);
  const discount = couponResult.discount || 0;

  // Allocate coupon discount across eligible lines and compute GST contained in each line.
  const shares = allocate(
    discount,
    lines.map((l) => (couponResult.eligibleKeys?.has(l.key) ? l.lineTotal : 0))
  );
  let tax = 0;
  lines.forEach((l, i) => {
    l.discount = shares[i];
    const taxable = l.lineTotal - l.discount;
    l.taxAmount = Math.round((taxable * l.taxRate) / (100 + l.taxRate));
    tax += l.taxAmount;
  });

  const afterDiscount = subtotal - discount;
  const shipping = !lines.length || afterDiscount >= env.FREE_SHIPPING_THRESHOLD ? 0 : env.SHIPPING_FEE;
  const codFee = paymentMethod === "cod" && lines.length ? env.COD_FEE : 0;
  const total = afterDiscount + shipping + codFee;

  let walletUsed = 0;
  if (useWallet && paymentMethod !== "cod") {
    const user = await User.findById(userId).select("walletBalance").lean();
    walletUsed = Math.min(user?.walletBalance || 0, total);
  }

  return {
    lines,
    issues,
    coupon: couponResult.coupon
      ? { code: couponResult.coupon.code, discount, description: couponResult.coupon.description }
      : couponCode || cart?.couponCode
        ? { code: couponCode || cart?.couponCode, error: couponResult.error }
        : null,
    pricing: { subtotal, mrpTotal, discount, shipping, codFee, tax, total },
    walletUsed,
    payable: total - walletUsed,
    freeShippingRemaining: Math.max(0, env.FREE_SHIPPING_THRESHOLD - afterDiscount),
  };
}

// ===========================================================================
// Inventory
// ===========================================================================
async function decrementStock(lines, session) {
  const done = [];
  for (const l of lines) {
    const r = await Product.updateOne(
      {
        _id: l.productId,
        status: "published",
        variants: { $elemMatch: { _id: l.variantId, stock: { $gte: l.qty }, isActive: { $ne: false } } },
      },
      { $inc: { "variants.$.stock": -l.qty, totalStock: -l.qty, soldCount: l.qty } },
      { session }
    );
    if (r.modifiedCount !== 1) {
      if (!session) await restoreStock(done.map((d) => ({ product: d.productId, variant: d.variantId, qty: d.qty })));
      throw ApiError.conflict(`"${l.name}" just went out of stock. Please review your cart.`, { code: "OUT_OF_STOCK" });
    }
    done.push(l);
  }
}

export async function restoreStock(items, session) {
  for (const i of items) {
    await Product.updateOne(
      { _id: i.product, "variants._id": i.variant },
      { $inc: { "variants.$.stock": i.qty, totalStock: i.qty, soldCount: -i.qty } },
      { session }
    );
  }
}

// ===========================================================================
// Wallet
// ===========================================================================
export async function walletMove(userId, type, amount, reason, orderId, session) {
  if (amount <= 0) return;
  const filter = { _id: userId, ...(type === "debit" && { walletBalance: { $gte: amount } }) };
  const user = await User.findOneAndUpdate(filter, { $inc: { walletBalance: type === "credit" ? amount : -amount } }, { returnDocument: "after", session });
  if (!user) throw ApiError.conflict("Insufficient wallet balance", { code: "WALLET_INSUFFICIENT" });
  await WalletTransaction.create([{ user: userId, type, amount, reason, order: orderId, balanceAfter: user.walletBalance }], { session });
}

// ===========================================================================
// Orders
// ===========================================================================
const orderNumber = () => {
  const d = new Date();
  const ymd = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  return `OD${ymd}${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
};

const hist = (status, by, note) => ({ status, at: new Date(), by, note });

export async function placeOrder(user, { address, paymentMethod, couponCode, useWallet, notes, gift }, req) {
  const quote = await buildQuote(user._id, { couponCode, paymentMethod, useWallet });
  if (!quote.lines.length) throw ApiError.badRequest("Your cart is empty", { code: "CART_EMPTY" });
  if (quote.issues.length) {
    throw ApiError.conflict("Some items in your cart need attention", { code: "CART_ISSUES", details: quote.issues });
  }
  if (quote.coupon?.error) throw ApiError.badRequest(quote.coupon.error, { code: "COUPON_INVALID" });

  // Fraud / risk rules
  if (paymentMethod === "cod" && quote.pricing.total > env.COD_MAX_ORDER) {
    throw ApiError.badRequest(`Cash on delivery is available for orders up to ₹${env.COD_MAX_ORDER / 100}`, { code: "COD_LIMIT" });
  }
  const serviceability = checkPincode(address.postalCode);
  if (!serviceability.serviceable) throw ApiError.badRequest("We don't deliver to this pincode yet", { code: "PINCODE_NOT_SERVICEABLE" });
  if (paymentMethod === "cod" && !serviceability.codAvailable) {
    throw ApiError.badRequest("Cash on delivery isn't available for this pincode. Please pay online.", { code: "COD_UNAVAILABLE" });
  }
  const recent = await Order.countDocuments({ user: user._id, createdAt: { $gte: new Date(Date.now() - 3600_000) } });
  if (recent >= env.MAX_ORDERS_PER_HOUR) throw ApiError.tooMany("Too many orders in a short time. Please try again later.");

  const fullyWallet = quote.walletUsed > 0 && quote.payable === 0;
  const immediate = paymentMethod === "cod" || fullyWallet;

  const order = await runAtomic(async (session) => {
    await decrementStock(quote.lines, session);
    const doc = {
      orderNumber: orderNumber(),
      user: user._id,
      items: quote.lines.map((l) => ({
        product: l.productId,
        variant: l.variantId,
        seller: l.sellerId,
        name: l.name,
        slug: l.slug,
        sku: l.sku,
        image: l.image,
        attributes: l.attributes,
        qty: l.qty,
        unitPrice: l.unitPrice,
        mrp: l.mrp,
        lineTotal: l.lineTotal,
        discount: l.discount,
        taxRate: l.taxRate,
        taxAmount: l.taxAmount,
        hsnCode: l.hsnCode,
        commissionRate: l.commissionRate,
        returnable: l.returnable,
        returnWindowDays: l.returnWindowDays,
        status: immediate ? "confirmed" : "pending",
        history: [hist(immediate ? "confirmed" : "pending", user._id)],
      })),
      shippingAddress: {
        fullName: address.fullName,
        phone: address.phone,
        line1: address.line1,
        line2: address.line2,
        landmark: address.landmark,
        city: address.city,
        state: address.state,
        postalCode: address.postalCode,
        country: address.country || "India",
      },
      pricing: quote.pricing,
      coupon: quote.coupon?.code ? { code: quote.coupon.code, discount: quote.pricing.discount } : undefined,
      payment: {
        method: paymentMethod === "cod" ? "cod" : fullyWallet ? "wallet" : "online",
        provider: paymentMethod === "cod" ? "cod" : fullyWallet ? "wallet" : env.PAYMENT_PROVIDER,
        status: paymentMethod === "cod" ? "cod_pending" : fullyWallet ? "paid" : "pending",
        walletUsed: quote.walletUsed,
        ...(fullyWallet && { paidAt: new Date() }),
      },
      status: immediate ? "confirmed" : "pending_payment",
      history: [hist(immediate ? "confirmed" : "pending_payment", user._id)],
      expiresAt: immediate ? undefined : new Date(Date.now() + env.PAYMENT_WINDOW_MIN * 60_000),
      notes,
      gift,
      ip: req?.ip,
    };
    if (immediate) doc.invoiceNumber = await invoiceNumber(session);
    const [created] = await Order.create([doc], { session });
    if (quote.walletUsed) await walletMove(user._id, "debit", quote.walletUsed, `Order ${created.orderNumber}`, created._id, session);
    if (quote.coupon?.code) await Coupon.updateOne({ code: quote.coupon.code }, { $inc: { usedCount: 1 } }, { session });
    await Cart.updateOne({ user: user._id }, { $set: { items: [], couponCode: null } }, { session });
    return created;
  });

  if (immediate) afterConfirmed(order, user);
  return order;
}

async function invoiceNumber(session) {
  const seq = await nextSeq(`invoice-${new Date().getFullYear()}`, session);
  return `INV-${new Date().getFullYear()}-${String(seq).padStart(6, "0")}`;
}

function afterConfirmed(order, user) {
  mail(user.email, templates.orderPlaced(order));
  notify(order.user, { title: "Order confirmed", body: `Order ${order.orderNumber} is confirmed`, link: `/account/orders/${order._id}`, type: "order" });
  const sellers = new Map();
  for (const i of order.items) sellers.set(String(i.seller), (sellers.get(String(i.seller)) || 0) + 1);
  for (const [sellerId, count] of sellers) {
    notify(sellerId, { title: "New order", body: `${count} item(s) in ${order.orderNumber}`, link: "/seller/orders", type: "order" });
    User.findById(sellerId).select("email").lean().then((s) => s && mail(s.email, templates.sellerNewOrder(order, count)));
  }
}

/** Idempotently marks an online order as paid (called from verify endpoint AND webhook). */
export async function markOrderPaid(orderId, { providerOrderId, providerPaymentId }) {
  const invoice = await invoiceNumber();
  const order = await Order.findOneAndUpdate(
    { _id: orderId, "payment.status": { $in: ["pending", "failed"] }, status: { $in: ["pending_payment", "payment_failed"] } },
    {
      $set: {
        "payment.status": "paid",
        "payment.providerPaymentId": providerPaymentId,
        "payment.paidAt": new Date(),
        status: "confirmed",
        invoiceNumber: invoice,
        "items.$[].status": "confirmed",
      },
      $unset: { expiresAt: 1 },
      $push: { history: hist("confirmed", undefined, "Payment received"), "items.$[].history": hist("confirmed") },
    },
    { returnDocument: "after" }
  );
  if (order) {
    const user = await User.findById(order.user).lean();
    afterConfirmed(order, user);
    return { order, changed: true };
  }
  // Payment for an order that was already cancelled/expired -> refund automatically.
  const existing = await Order.findById(orderId);
  if (existing && existing.status === "cancelled" && existing.payment.status !== "paid" && providerPaymentId) {
    logger.warn({ order: existing.orderNumber }, "Payment received for cancelled order — auto refunding");
    existing.payment.status = "paid";
    existing.payment.providerPaymentId = providerPaymentId;
    existing.payment.providerOrderId ||= providerOrderId;
    await existing.save();
    const online = existing.pricing.total - (existing.payment.walletUsed || 0);
    await refund(existing, online, { reason: "Payment received after order expiry", to: "source" });
  }
  return { order: existing, changed: false };
}

export async function markPaymentFailed(orderId, reason) {
  await Order.updateOne(
    { _id: orderId, "payment.status": "pending", status: "pending_payment" },
    { $set: { "payment.status": "failed", status: "payment_failed" }, $push: { history: hist("payment_failed", undefined, reason) } }
  );
}

// ---------- status machine ----------
const TRANSITIONS = {
  pending: ["cancelled"],
  confirmed: ["packed", "cancelled"],
  packed: ["shipped", "cancelled"],
  shipped: ["out_for_delivery", "delivered"],
  out_for_delivery: ["delivered"],
  delivered: ["return_requested"],
  return_requested: ["returned", "delivered"],
  returned: ["refunded"],
};
export const canTransition = (from, to) => (TRANSITIONS[from] || []).includes(to);

export function deriveOrderStatus(order) {
  if (order.status === "pending_payment" || order.status === "payment_failed") {
    if (order.items.every((i) => i.status === "cancelled")) return "cancelled";
    return order.status;
  }
  const active = order.items.filter((i) => i.status !== "cancelled").map((i) => i.status);
  if (!active.length) return "cancelled";
  const done = (s) => ["delivered", "return_requested", "returned", "refunded"].includes(s);
  if (active.every(done)) {
    const windowOver = order.items.every(
      (i) => i.status === "cancelled" || (i.deliveredAt && Date.now() > i.deliveredAt.getTime() + i.returnWindowDays * 86400_000)
    );
    return windowOver ? "completed" : "delivered";
  }
  if (active.some((s) => ["shipped", "out_for_delivery"].includes(s) || done(s))) return "shipped";
  if (active.some((s) => s === "packed")) return "processing";
  return "confirmed";
}

/** Seller/admin fulfilment update for one item. */
export async function updateItemStatus(order, item, to, actor, { tracking, note } = {}) {
  if (!canTransition(item.status, to)) {
    throw ApiError.badRequest(`Cannot move item from "${item.status}" to "${to}"`, { code: "INVALID_TRANSITION" });
  }
  if (to === "cancelled") return cancelItems(order, [item._id], actor, note || "Cancelled by seller");
  if (to === "shipped") {
    if (!tracking?.carrier || !tracking?.trackingNumber) throw ApiError.badRequest("Carrier and tracking number are required to ship");
    item.tracking = tracking;
    item.shippedAt = new Date();
  }
  if (to === "delivered") item.deliveredAt = new Date();
  item.status = to;
  item.history.push(hist(to, actor._id, note));
  if (to === "delivered" && order.payment.method === "cod" && order.items.every((i) => ["delivered", "cancelled"].includes(i.status))) {
    order.payment.status = "paid";
    order.payment.paidAt = new Date();
  }
  const newStatus = deriveOrderStatus(order);
  if (newStatus !== order.status) {
    order.status = newStatus;
    order.history.push(hist(newStatus, actor._id));
  }
  await order.save();
  if (to === "delivered") await creditSeller(order, item);

  const buyer = await User.findById(order.user).select("email").lean();
  if (["shipped", "out_for_delivery", "delivered"].includes(to) && buyer) mail(buyer.email, templates.orderStatus(order, item, to));
  notify(order.user, { title: `Item ${to.replace(/_/g, " ")}`, body: item.name, link: `/account/orders/${order._id}`, type: "order" });
  return order;
}

/** Cancels items (buyer, seller or admin), restocks and refunds anything already paid. */
export async function cancelItems(order, itemIds, actor, reason) {
  const ids = itemIds.map(String);
  const targets = order.items.filter((i) => ids.includes(String(i._id)));
  if (!targets.length) throw ApiError.notFound("Item not found in order");
  for (const t of targets) {
    if (!["pending", "confirmed", "packed"].includes(t.status)) {
      throw ApiError.badRequest(`"${t.name}" can no longer be cancelled (status: ${t.status})`, { code: "NOT_CANCELLABLE" });
    }
  }
  await runAtomic(async (session) => {
    await restoreStock(targets.map((t) => ({ product: t.product, variant: t.variant, qty: t.qty })), session);
    for (const t of targets) {
      t.status = "cancelled";
      t.cancelledAt = new Date();
      t.cancelReason = reason;
      t.history.push(hist("cancelled", actor?._id, reason));
    }
    const newStatus = deriveOrderStatus(order);
    if (newStatus !== order.status) {
      order.status = newStatus;
      order.history.push(hist(newStatus, actor?._id, reason));
    }
    if (newStatus === "cancelled" && order.coupon?.code) {
      await Coupon.updateOne({ code: order.coupon.code, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } }, { session });
    }
    await order.save({ session });
  });

  const paid = order.payment.status === "paid" || order.payment.status === "partially_refunded";
  const walletOnlyPending = order.payment.status === "pending" && order.payment.walletUsed > 0;
  if (paid || walletOnlyPending) {
    const allCancelled = order.items.every((i) => i.status === "cancelled");
    const alreadyRefunded = order.payment.refunds.reduce((s, r) => s + r.amount, 0);
    const paidAmount = paid ? order.pricing.total : order.payment.walletUsed;
    let amount = allCancelled
      ? paidAmount - alreadyRefunded
      : targets.reduce((s, t) => s + t.lineTotal - t.discount, 0);
    amount = Math.min(amount, paidAmount - alreadyRefunded);
    if (amount > 0) await refund(order, amount, { reason, to: walletOnlyPending ? "wallet" : "source" });
    for (const t of targets) t.refundedAmount = t.lineTotal - t.discount;
    await order.save();
  }
  return order;
}

/**
 * Refunds money to the buyer. Online money goes back through the gateway, wallet money (and COD) to the wallet.
 */
export async function refund(order, amount, { reason, itemId, to = "source" } = {}) {
  if (amount <= 0) return;
  const refundedOnline = order.payment.refunds.filter((r) => r.to === "source").reduce((s, r) => s + r.amount, 0);
  const onlinePaid =
    order.payment.method === "online" && ["paid", "partially_refunded"].includes(order.payment.status)
      ? order.pricing.total - (order.payment.walletUsed || 0)
      : 0;
  const onlineRemaining = Math.max(0, onlinePaid - refundedOnline);
  const toSource = to === "source" ? Math.min(amount, onlineRemaining) : 0;
  const toWallet = amount - toSource;

  if (toSource > 0) {
    const r = await payments.provider(order.payment.provider).refund(order.payment.providerPaymentId, toSource, {
      order: order.orderNumber,
    });
    order.payment.refunds.push({ amount: toSource, providerRefundId: r.id, to: "source", reason, itemId });
  }
  if (toWallet > 0) {
    await walletMove(order.user, "credit", toWallet, `Refund for ${order.orderNumber}`, order._id);
    order.payment.refunds.push({ amount: toWallet, to: "wallet", reason, itemId });
  }
  const totalRefunded = order.payment.refunds.reduce((s, r) => s + r.amount, 0);
  const paidTotal = order.payment.status === "pending" ? order.payment.walletUsed : order.pricing.total;
  order.payment.status = totalRefunded >= paidTotal ? "refunded" : "partially_refunded";
  await order.save();
  const buyer = await User.findById(order.user).select("email").lean();
  if (buyer) mail(buyer.email, templates.refund(order, amount, toSource > 0 ? "source" : "wallet"));
}

// ===========================================================================
// Seller ledger
// ===========================================================================
export async function creditSeller(order, item) {
  const net = item.lineTotal - item.discount;
  const commission = Math.round((net * item.commissionRate) / 100);
  const availableAt = new Date(Date.now() + (item.returnable ? item.returnWindowDays : 0) * 86400_000);
  try {
    await LedgerEntry.insertMany(
      [
        { seller: item.seller, order: order._id, item: item._id, type: "sale", amount: net, availableAt, note: `${order.orderNumber} · ${item.name}` },
        { seller: item.seller, order: order._id, item: item._id, type: "commission", amount: -commission, availableAt, note: `${item.commissionRate}% commission` },
      ],
      { ordered: false }
    );
  } catch (err) {
    if (err.code !== 11000) throw err; // duplicate = already credited (idempotent)
  }
}

export async function debitSellerForReturn(order, item, amount) {
  await LedgerEntry.updateMany({ item: item._id, status: "pending" }, { $set: { availableAt: new Date() } });
  const commissionBack = Math.round((amount * item.commissionRate) / 100);
  await LedgerEntry.create({
    seller: item.seller,
    order: order._id,
    item: item._id,
    type: "refund",
    amount: -(amount - commissionBack),
    status: "available",
    note: `Return refund ${order.orderNumber} · ${item.name}`,
  });
}

/** Seller-side money summary in paise. */
export async function sellerBalances(sellerId) {
  await LedgerEntry.updateMany(
    { seller: sellerId, status: "pending", availableAt: { $lte: new Date() } },
    { $set: { status: "available" } }
  );
  const rows = await LedgerEntry.aggregate([
    { $match: { seller: new mongoose.Types.ObjectId(String(sellerId)) } },
    { $group: { _id: "$status", amount: { $sum: "$amount" } } },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r._id, r.amount]));
  return { pending: by.pending || 0, available: by.available || 0, paidOut: by.paid || 0 };
}

