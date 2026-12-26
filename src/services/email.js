import nodemailer from "nodemailer";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { formatINR } from "../lib/util.js";

let transporter;
/** Emails captured in test mode, so tests can read OTPs / links. */
export const outbox = [];

function getTransporter() {
  if (transporter) return transporter;
  if (env.isTest) {
    transporter = nodemailer.createTransport({ jsonTransport: true });
  } else if (env.SMTP_HOST || env.smtpUser) {
    transporter = nodemailer.createTransport({
      host: env.SMTP_HOST || "smtp.gmail.com",
      port: env.SMTP_PORT || 465,
      secure: env.SMTP_SECURE,
      auth: env.smtpUser ? { user: env.smtpUser, pass: env.smtpPass } : undefined,
    });
  } else {
    logger.warn("SMTP not configured — emails are logged to the console (dev mode)");
    transporter = nodemailer.createTransport({ jsonTransport: true });
  }
  return transporter;
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function layout(title, bodyHtml) {
  return `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px">
  <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden">
  <tr><td style="background:#16a34a;color:#fff;padding:16px 24px;font-size:20px;font-weight:bold">${esc(env.APP_NAME)}</td></tr>
  <tr><td style="padding:24px"><h2 style="margin:0 0 12px;font-size:18px">${esc(title)}</h2>${bodyHtml}</td></tr>
  <tr><td style="padding:16px 24px;font-size:12px;color:#6b7280;border-top:1px solid #eee">
  You received this email because of activity on your ${esc(env.APP_NAME)} account.
  <a href="${env.FRONTEND_URL}/help" style="color:#16a34a">Help centre</a></td></tr>
  </table></td></tr></table></body></html>`;
}

const button = (href, label) =>
  `<p><a href="${esc(href)}" style="display:inline-block;background:#16a34a;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">${esc(label)}</a></p>`;

export async function sendMail({ to, subject, html, text }) {
  const msg = { from: env.mailFrom, to, subject, html, text: text || html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() };
  if (env.isTest) {
    outbox.push(msg);
    return;
  }
  const info = await getTransporter().sendMail(msg);
  if (info.message && !env.isProd) logger.info({ to, subject }, "Email (dev transport)");
}

/** Fire-and-forget with retry: email failures must never fail the request. */
export function queueMail(msg, attempt = 1) {
  sendMail(msg).catch((err) => {
    if (attempt < 3) setTimeout(() => queueMail(msg, attempt + 1), attempt * 5000).unref?.();
    else logger.error({ err: err.message, to: msg.to, subject: msg.subject }, "Email delivery failed");
  });
}

// ---------- Templates ----------
export const templates = {
  otp: (code) => ({
    subject: `${code} is your ${env.APP_NAME} verification code`,
    html: layout(
      "Verify your email",
      `<p>Your one-time code is:</p><p style="font-size:28px;letter-spacing:6px;font-weight:bold">${esc(code)}</p><p>It expires in 10 minutes. If you did not request it, ignore this email.</p>`
    ),
  }),
  welcome: (name) => ({
    subject: `Welcome to ${env.APP_NAME}!`,
    html: layout(`Welcome, ${name || "there"}!`, `<p>Your account is ready. Start exploring today's deals.</p>${button(env.FRONTEND_URL, "Start shopping")}`),
  }),
  resetPassword: (url) => ({
    subject: "Reset your password",
    html: layout("Reset your password", `<p>Click the button below to choose a new password. The link is valid for 30 minutes.</p>${button(url, "Reset password")}<p>If you didn't ask for this, you can safely ignore this email.</p>`),
  }),
  passwordChanged: () => ({
    subject: "Your password was changed",
    html: layout("Password changed", `<p>Your password was just changed and all other sessions were signed out. If this wasn't you, reset your password immediately and contact support.</p>`),
  }),
  newLogin: ({ ip, userAgent }) => ({
    subject: "New sign-in to your account",
    html: layout("New sign-in detected", `<p>We noticed a sign-in from a new device.</p><p><b>IP:</b> ${esc(ip)}<br><b>Device:</b> ${esc(userAgent)}</p><p>If this wasn't you, change your password now.</p>`),
  }),
  orderPlaced: (order) => ({
    subject: `Order ${order.orderNumber} confirmed`,
    html: layout(
      "Thanks for your order!",
      `<p>Order <b>${esc(order.orderNumber)}</b> has been confirmed.</p>
      <table width="100%" cellpadding="6" style="border-collapse:collapse;font-size:14px">
      ${order.items.map((i) => `<tr style="border-bottom:1px solid #eee"><td>${esc(i.name)} × ${i.qty}</td><td align="right">${formatINR(i.lineTotal)}</td></tr>`).join("")}
      <tr><td><b>Total</b></td><td align="right"><b>${formatINR(order.pricing.total)}</b></td></tr></table>
      ${button(`${env.FRONTEND_URL}/account/orders/${order._id}`, "View order")}`
    ),
  }),
  orderStatus: (order, item, status) => ({
    subject: `Update on order ${order.orderNumber}: ${status.replace(/_/g, " ")}`,
    html: layout(
      `Your item is ${status.replace(/_/g, " ")}`,
      `<p><b>${esc(item.name)}</b> from order ${esc(order.orderNumber)} is now <b>${esc(status.replace(/_/g, " "))}</b>.</p>
      ${item.tracking?.trackingNumber ? `<p>Carrier: ${esc(item.tracking.carrier)}<br>Tracking #: ${esc(item.tracking.trackingNumber)}</p>` : ""}
      ${button(`${env.FRONTEND_URL}/account/orders/${order._id}`, "Track order")}`
    ),
  }),
  refund: (order, amount, to) => ({
    subject: `Refund of ${formatINR(amount)} initiated`,
    html: layout("Refund initiated", `<p>We've initiated a refund of <b>${formatINR(amount)}</b> for order ${esc(order.orderNumber)} to your ${to === "wallet" ? "store wallet (available immediately)" : "original payment method (5–7 business days)"}.</p>`),
  }),
  abandonedCart: (name, count) => ({
    subject: "You left something in your cart",
    html: layout(`Still thinking it over, ${name || "there"}?`, `<p>You have ${count} item(s) waiting in your cart. Items sell out fast!</p>${button(`${env.FRONTEND_URL}/cart`, "Return to cart")}`),
  }),
  sellerNewOrder: (order, count) => ({
    subject: `New order ${order.orderNumber} to fulfil`,
    html: layout("You have a new order", `<p>${count} item(s) in order <b>${esc(order.orderNumber)}</b> are waiting to be packed.</p>${button(`${env.FRONTEND_URL}/seller/orders`, "Open seller dashboard")}`),
  }),
  sellerDecision: (approved, notes) => ({
    subject: approved ? "Your seller account is approved" : "Update on your seller application",
    html: layout(approved ? "Welcome aboard!" : "Application update", approved ? `<p>You can now list products.</p>${button(`${env.FRONTEND_URL}/seller`, "Go to seller dashboard")}` : `<p>Your application was not approved.</p><p>${esc(notes || "")}</p>`),
  }),
  backInStock: (product) => ({
    subject: `${product.name} is back in stock`,
    html: layout("Back in stock", `<p><b>${esc(product.name)}</b> from your wishlist is available again.</p>${button(`${env.FRONTEND_URL}/product/${product.slug}`, "Buy now")}`),
  }),
  priceDrop: (product, oldPrice) => ({
    subject: `Price drop: ${product.name}`,
    html: layout("Price drop on your wishlist", `<p><b>${esc(product.name)}</b> dropped from ${formatINR(oldPrice)} to <b>${formatINR(product.priceMin)}</b>.</p>${button(`${env.FRONTEND_URL}/product/${product.slug}`, "View product")}`),
  }),
  ticketReply: (ticket, text) => ({
    subject: `Re: ${ticket.subject}`,
    html: layout("Support replied to your request", `<p>${esc(text)}</p>`),
  }),
};

export const mail = (to, tpl) => queueMail({ to, ...tpl });
