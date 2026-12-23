import { z } from "zod";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { ApiError } from "../lib/errors.js";
import { module, zId } from "../lib/router.js";
import { randomToken, send } from "../lib/util.js";
import { Order, User, WebhookEvent } from "../models/index.js";
import { payments } from "../services/payments.js";
import { markOrderPaid, markPaymentFailed } from "../services/commerce.js";

const m = module("/api/v1/payments", "Payments");
export default m;

async function payableOrder(req) {
  const order = await Order.findOne({ _id: req.valid.params.orderId, user: req.user._id });
  if (!order) throw ApiError.notFound("Order not found");
  if (order.payment.method !== "online") throw ApiError.badRequest("This order does not need online payment");
  if (order.payment.status === "paid") throw ApiError.conflict("Order is already paid", { code: "ALREADY_PAID" });
  if (!["pending_payment", "payment_failed"].includes(order.status)) {
    throw ApiError.badRequest("This order can no longer be paid", { code: "ORDER_NOT_PAYABLE" });
  }
  if (order.expiresAt && order.expiresAt < new Date()) throw ApiError.badRequest("Payment window has expired", { code: "PAYMENT_EXPIRED" });
  return order;
}

m.post("/:orderId/initiate", { auth: true, summary: "Create gateway order for checkout", params: z.object({ orderId: zId }) }, async (req, res) => {
  const order = await payableOrder(req);
  const provider = payments.active();
  const amount = order.pricing.total - (order.payment.walletUsed || 0);
  if (!order.payment.providerOrderId || order.payment.provider !== provider.name) {
    const gw = await provider.createOrder({ amount, currency: env.CURRENCY, receipt: order.orderNumber, notes: { orderId: String(order._id) } });
    order.payment.providerOrderId = gw.id;
    order.payment.provider = provider.name;
    await order.save();
  }
  const user = await User.findById(req.user._id).select("fullName email phone").lean();
  send(res, {
    provider: provider.name,
    ...provider.checkoutConfig(),
    providerOrderId: order.payment.providerOrderId,
    amount,
    currency: env.CURRENCY,
    orderNumber: order.orderNumber,
    name: env.APP_NAME,
    prefill: { name: user.fullName, email: user.email, contact: user.phone },
    expiresAt: order.expiresAt,
  });
});

m.post(
  "/:orderId/verify",
  {
    auth: true,
    summary: "Verify gateway signature after checkout success",
    params: z.object({ orderId: zId }),
    body: z.object({ providerOrderId: z.string().max(100), providerPaymentId: z.string().max(100), signature: z.string().max(200) }),
  },
  async (req, res) => {
    const order = await Order.findOne({ _id: req.valid.params.orderId, user: req.user._id });
    if (!order) throw ApiError.notFound("Order not found");
    const { providerOrderId, providerPaymentId, signature } = req.valid.body;
    if (order.payment.status === "paid") return send(res, order, { message: "Payment already confirmed" });
    if (providerOrderId !== order.payment.providerOrderId) throw ApiError.badRequest("Payment does not belong to this order");
    const provider = payments.provider(order.payment.provider);
    if (!provider.verifyPayment({ providerOrderId, providerPaymentId, signature })) {
      await markPaymentFailed(order._id, "Signature verification failed");
      throw ApiError.badRequest("Payment verification failed", { code: "PAYMENT_VERIFICATION_FAILED" });
    }
    const { order: updated } = await markOrderPaid(order._id, { providerOrderId, providerPaymentId });
    send(res, updated, { message: "Payment successful" });
  }
);

m.post(
  "/:orderId/failed",
  { auth: true, summary: "Report a failed / dismissed checkout", params: z.object({ orderId: zId }), body: z.object({ reason: z.string().max(300).optional() }) },
  async (req, res) => {
    const order = await Order.findOne({ _id: req.valid.params.orderId, user: req.user._id }).select("_id").lean();
    if (!order) throw ApiError.notFound("Order not found");
    await markPaymentFailed(order._id, req.valid.body.reason || "Checkout failed");
    send(res, null, { message: "You can retry the payment from your orders page" });
  }
);

/** DEV ONLY: simulates the gateway checkout so the full flow works without Razorpay keys. */
m.post(
  "/:orderId/mock-complete",
  { auth: true, summary: "Simulate gateway checkout (mock provider only)", params: z.object({ orderId: zId }), body: z.object({ outcome: z.enum(["success", "failure"]) }) },
  async (req, res) => {
    if (env.PAYMENT_PROVIDER !== "mock") throw ApiError.notFound();
    const order = await payableOrder(req);
    if (!order.payment.providerOrderId) throw ApiError.badRequest("Initiate payment first");
    if (req.valid.body.outcome === "failure") {
      await markPaymentFailed(order._id, "Simulated failure");
      return send(res, { status: "failed" });
    }
    const providerPaymentId = `mock_pay_${randomToken(9)}`;
    send(res, {
      status: "success",
      providerOrderId: order.payment.providerOrderId,
      providerPaymentId,
      signature: payments.mockSign(order.payment.providerOrderId, providerPaymentId),
    });
  }
);

/**
 * Gateway webhook (source of truth). Configure in Razorpay dashboard:
 *   URL: {API}/api/v1/payments/webhooks/razorpay   Events: payment.captured, payment.failed, refund.processed
 */
m.post("/webhooks/:provider", { summary: "Payment gateway webhook", params: z.object({ provider: z.enum(["razorpay", "mock"]) }) }, async (req, res) => {
  const name = req.valid.params.provider;
  if (name === "mock" && env.PAYMENT_PROVIDER !== "mock") throw ApiError.notFound();
  const provider = payments.provider(name);
  const signature = req.get("x-razorpay-signature") || req.get("x-mock-signature");
  if (!req.rawBody || !provider.verifyWebhook(req.rawBody, signature)) {
    logger.warn({ provider: name }, "Rejected webhook with invalid signature");
    throw ApiError.badRequest("Invalid signature");
  }
  const event = JSON.parse(req.rawBody);
  const eventId = req.get("x-razorpay-event-id") || event.id || `${event.event}:${event.payload?.payment?.entity?.id}`;
  try {
    await WebhookEvent.create({ provider: name, eventId, type: event.event });
  } catch (err) {
    if (err.code === 11000) return res.json({ ok: true, duplicate: true });
    throw err;
  }
  const payment = event.payload?.payment?.entity;
  if (payment?.order_id) {
    const order = await Order.findOne({ "payment.providerOrderId": payment.order_id }).select("_id").lean();
    if (order && ["payment.captured", "order.paid"].includes(event.event)) {
      await markOrderPaid(order._id, { providerOrderId: payment.order_id, providerPaymentId: payment.id });
    } else if (order && event.event === "payment.failed") {
      await markPaymentFailed(order._id, payment.error_description || "Payment failed");
    }
  }
  res.json({ ok: true });
});
