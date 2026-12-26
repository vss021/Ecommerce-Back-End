import mongoose from "mongoose";
import { logger } from "../config/logger.js";
import { Order, Cart, User, LedgerEntry, Coupon } from "../models/index.js";
import { restoreStock, walletMove, deriveOrderStatus } from "../services/commerce.js";
import { mail, templates } from "../services/email.js";

/**
 * Lightweight scheduler with a MongoDB lease lock so only one API instance runs each job.
 * (For heavy workloads swap for BullMQ + Redis; the job functions stay the same.)
 */
const Lock = mongoose.model("JobLock", new mongoose.Schema({ _id: String, lockedUntil: Date }, { versionKey: false }));

async function acquire(name, ms) {
  const now = new Date();
  try {
    const r = await Lock.findOneAndUpdate(
      { _id: name, $or: [{ lockedUntil: { $lt: now } }, { lockedUntil: null }] },
      { lockedUntil: new Date(now.getTime() + ms) },
      { upsert: true, returnDocument: "after" }
    );
    return Boolean(r);
  } catch (err) {
    if (err.code === 11000) return false;
    throw err;
  }
}

export async function expireUnpaidOrders() {
  const due = await Order.find({ status: { $in: ["pending_payment", "payment_failed"] }, expiresAt: { $lt: new Date() } }).limit(200);
  let n = 0;
  for (const o of due) {
    const claimed = await Order.updateOne(
      { _id: o._id, status: o.status, "payment.status": { $ne: "paid" } },
      {
        $set: { status: "cancelled", "items.$[].status": "cancelled", "items.$[].cancelledAt": new Date(), "items.$[].cancelReason": "Payment not completed" },
        $push: { history: { status: "cancelled", at: new Date(), note: "Payment window expired" } },
      }
    );
    if (!claimed.modifiedCount) continue;
    await restoreStock(o.items.map((i) => ({ product: i.product, variant: i.variant, qty: i.qty })));
    if (o.coupon?.code) await Coupon.updateOne({ code: o.coupon.code, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } });
    if (o.payment.walletUsed) await walletMove(o.user, "credit", o.payment.walletUsed, `Refund for expired order ${o.orderNumber}`, o._id);
    n++;
  }
  if (n) logger.info({ n }, "Expired unpaid orders");
  return n;
}

export async function abandonedCartReminders() {
  const carts = await Cart.find({
    "items.0": { $exists: true },
    updatedAt: { $lt: new Date(Date.now() - 24 * 3600_000), $gt: new Date(Date.now() - 7 * 86400_000) },
    remindedAt: null,
  }).limit(200);
  for (const c of carts) {
    const user = await User.findById(c.user).select("email fullName status").lean();
    if (user?.status === "active") mail(user.email, templates.abandonedCart(user.fullName, c.items.length));
    await Cart.updateOne({ _id: c._id }, { remindedAt: new Date() }, { timestamps: false });
  }
  return carts.length;
}

export async function matureLedger() {
  const r = await LedgerEntry.updateMany({ status: "pending", availableAt: { $lte: new Date() } }, { status: "available" });
  return r.modifiedCount;
}

export async function completeOrders() {
  const orders = await Order.find({ status: "delivered", updatedAt: { $lt: new Date(Date.now() - 86400_000) } }).limit(500);
  let n = 0;
  for (const o of orders) {
    const s = deriveOrderStatus(o);
    if (s !== o.status) {
      o.status = s;
      o.history.push({ status: s, at: new Date() });
      await o.save();
      n++;
    }
  }
  return n;
}

const JOBS = [
  { name: "expire-unpaid-orders", every: 60_000, fn: expireUnpaidOrders },
  { name: "abandoned-cart", every: 30 * 60_000, fn: abandonedCartReminders },
  { name: "mature-ledger", every: 60 * 60_000, fn: matureLedger },
  { name: "complete-orders", every: 6 * 60 * 60_000, fn: completeOrders },
];

const timers = [];
export function startJobs() {
  for (const job of JOBS) {
    const run = async () => {
      try {
        if (await acquire(job.name, job.every - 1000)) await job.fn();
      } catch (err) {
        logger.error({ err: err.message, job: job.name }, "Job failed");
      }
    };
    timers.push(setInterval(run, job.every).unref());
    setTimeout(run, 5000).unref();
  }
  logger.info(`Started ${JOBS.length} background jobs`);
}
export const stopJobs = () => timers.forEach(clearInterval);
