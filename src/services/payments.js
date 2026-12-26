import crypto from "node:crypto";
import { env } from "../config/env.js";
import { ApiError } from "../lib/errors.js";
import { randomToken, safeEqual } from "../lib/util.js";

const hmac = (secret, data) => crypto.createHmac("sha256", secret).update(data).digest("hex");

// ---------------------------------------------------------------------------
// Razorpay (UPI, cards, netbanking, wallets). Docs: https://razorpay.com/docs/api/
// ---------------------------------------------------------------------------
const razorpay = {
  name: "razorpay",
  async call(path, body) {
    const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString("base64");
    const res = await fetch(`https://api.razorpay.com/v1${path}`, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new ApiError(502, json?.error?.description || "Payment gateway error", { code: "PAYMENT_GATEWAY_ERROR" });
    }
    return json;
  },
  async createOrder({ amount, currency, receipt, notes }) {
    const r = await this.call("/orders", { amount, currency, receipt, notes, payment_capture: 1 });
    return { id: r.id, amount: r.amount, currency: r.currency };
  },
  verifyPayment({ providerOrderId, providerPaymentId, signature }) {
    return safeEqual(hmac(env.RAZORPAY_KEY_SECRET, `${providerOrderId}|${providerPaymentId}`), signature);
  },
  verifyWebhook(rawBody, signature) {
    if (!env.RAZORPAY_WEBHOOK_SECRET) return false;
    return safeEqual(hmac(env.RAZORPAY_WEBHOOK_SECRET, rawBody), signature);
  },
  async refund(paymentId, amount, notes) {
    const r = await this.call(`/payments/${encodeURIComponent(paymentId)}/refund`, { amount, notes, speed: "normal" });
    return { id: r.id, status: r.status };
  },
  checkoutConfig: () => ({ key: env.RAZORPAY_KEY_ID }),
};

// ---------------------------------------------------------------------------
// Mock provider for development & automated tests (refused in production by env.js).
// ---------------------------------------------------------------------------
const MOCK_SECRET = "mock-gateway-secret";
const mock = {
  name: "mock",
  async createOrder({ amount, currency }) {
    return { id: `mock_order_${randomToken(9)}`, amount, currency };
  },
  /** Used by the dev-only "simulate payment" endpoint. */
  sign(providerOrderId, providerPaymentId) {
    return hmac(MOCK_SECRET, `${providerOrderId}|${providerPaymentId}`);
  },
  verifyPayment({ providerOrderId, providerPaymentId, signature }) {
    return safeEqual(this.sign(providerOrderId, providerPaymentId), signature);
  },
  verifyWebhook(rawBody, signature) {
    return safeEqual(hmac(MOCK_SECRET, rawBody), signature);
  },
  async refund() {
    return { id: `mock_rfnd_${randomToken(9)}`, status: "processed" };
  },
  checkoutConfig: () => ({ key: "mock" }),
};

const providers = { razorpay, mock };

export const payments = {
  active: () => providers[env.PAYMENT_PROVIDER],
  provider(name) {
    const p = providers[name];
    if (!p) throw ApiError.badRequest(`Refunds for provider "${name}" are not supported`);
    return p;
  },
  mockSign: (o, p) => mock.sign(o, p),
  mockWebhookSign: (raw) => hmac(MOCK_SECRET, raw),
};
