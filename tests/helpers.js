import { inject, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import request from "supertest";
import { connectDB } from "../src/config/db.js";
import { createApp } from "../src/app.js";
import { outbox } from "../src/services/email.js";
import { cache } from "../src/lib/util.js";
import { User, Category, Product, SellerProfile } from "../src/models/index.js";

export let app;

/** Connects a fresh database per test file. */
export function useTestDb() {
  beforeAll(async () => {
    const uri = inject("mongoUri");
    const dbName = `test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await connectDB(uri.replace(/\/(\?|$)/, `/${dbName}$1`));
    await Promise.all(Object.values(mongoose.models).map((m) => m.createIndexes()));
    app = createApp();
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    cache.clear();
  });
}

/** A supertest agent that keeps cookies and sends the CSRF header automatically. */
export async function client() {
  const agent = request.agent(app);
  const res = await agent.get("/api/v1/auth/csrf");
  const token = res.body.data.csrfToken;
  const wrap = (method) => (url) => agent[method](url).set("X-CSRF-Token", token);
  return { agent, csrf: token, get: (url) => agent.get(url), post: wrap("post"), put: wrap("put"), patch: wrap("patch"), delete: wrap("delete") };
}

export const lastOtp = (email) => {
  const mail = [...outbox].reverse().find((m) => m.to === email && /verification code/.test(m.subject));
  return mail?.subject.match(/^(\d{6})/)?.[1];
};
export const lastMailTo = (email) => [...outbox].reverse().find((m) => m.to === email);

let n = 0;
/** Signs up + verifies a shopper and returns a logged-in client. */
export async function shopper(overrides = {}) {
  const c = await client();
  const email = overrides.email || `user${++n}_${Date.now()}@test.dev`;
  const password = "Passw0rd!x";
  await c.post("/api/v1/auth/signup").send({ fullName: "Test User", email, phone: "9876543210", password }).expect(201);
  await c.post("/api/v1/auth/otp/verify").send({ email, code: lastOtp(email) }).expect(200);
  const user = await User.findOne({ email });
  return { ...c, user, email, password };
}

export async function seller() {
  const s = await shopper();
  await SellerProfile.create({
    user: s.user._id,
    storeName: `Store ${n}`,
    slug: `store-${n}-${Date.now()}`,
    kycStatus: "approved",
    autoApproveProducts: true,
    pickupAddress: { line1: "1 Market Rd", city: "Jaipur", state: "Rajasthan", postalCode: "302001" },
  });
  await User.updateOne({ _id: s.user._id }, { role: "seller" });
  return s;
}

export async function admin() {
  const a = await shopper();
  await User.updateOne({ _id: a.user._id }, { role: "admin" });
  return a;
}

export async function category(name = `Cat ${++n}`) {
  return Category.create({ name, slug: `${name.toLowerCase().replace(/\s+/g, "-")}-${n}` });
}

export async function product(sellerUser, cat, overrides = {}) {
  return Product.create({
    seller: sellerUser._id,
    name: overrides.name || `Product ${++n}`,
    slug: `product-${n}-${Date.now()}`,
    description: "A very good product description for testing purposes.",
    category: cat._id,
    images: [{ url: "https://example.com/a.jpg" }],
    status: "published",
    publishedAt: new Date(),
    taxRate: 18,
    variants: [{ sku: `SKU-${n}`, price: 50000, mrp: 80000, stock: 5, attributes: { size: "M" } }],
    ...overrides,
  });
}

export async function addAddress(c) {
  const res = await c
    .post("/api/v1/addresses")
    .send({ fullName: "Test User", phone: "9876543210", line1: "12 MG Road", city: "Jaipur", state: "Rajasthan", postalCode: "302001" })
    .expect(201);
  return res.body.data._id;
}
