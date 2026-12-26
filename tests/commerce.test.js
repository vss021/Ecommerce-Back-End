import { describe, it, expect } from "vitest";
import { useTestDb, shopper, seller, admin, category, product, addAddress } from "./helpers.js";
import { Product, Order, Coupon, User, LedgerEntry } from "../src/models/index.js";
import { expireUnpaidOrders } from "../src/jobs/index.js";
import { payments } from "../src/services/payments.js";
import request from "supertest";
import { app } from "./helpers.js";

useTestDb();

async function setup(stock = 5) {
  const s = await seller();
  const cat = await category();
  const p = await product(s.user, cat, { variants: [{ sku: `S-${Date.now()}`, price: 50000, mrp: 80000, stock, attributes: { size: "M" } }] });
  const buyer = await shopper();
  const addressId = await addAddress(buyer);
  return { s, cat, p, v: p.variants[0], buyer, addressId };
}

describe("catalog", () => {
  it("lists only published products and supports search, filters and facets", async () => {
    const { s, cat, p, buyer } = await setup();
    await product(s.user, cat, { name: "Hidden Draft", status: "draft" });
    await product(s.user, cat, { name: "Blue Running Shoes", brand: "Zoom", variants: [{ sku: "RUN-1", price: 199900, mrp: 249900, stock: 3, attributes: { size: "9" } }] });

    const all = await buyer.get(`/api/v1/products?category=${cat.slug}`).expect(200);
    expect(all.body.data.map((x) => x.name)).not.toContain("Hidden Draft");
    expect(all.body.meta.total).toBe(2);

    const search = await buyer.get("/api/v1/products?q=running").expect(200);
    expect(search.body.data[0].name).toBe("Blue Running Shoes");
    const partial = await buyer.get("/api/v1/products?q=runn").expect(200); // regex fallback
    expect(partial.body.data[0].name).toBe("Blue Running Shoes");

    const cheap = await buyer.get(`/api/v1/products?category=${cat.slug}&maxPrice=100000`).expect(200);
    expect(cheap.body.data.map((x) => x.slug)).toEqual([p.slug]);

    const facets = await buyer.get(`/api/v1/products/facets?category=${cat.slug}`).expect(200);
    expect(facets.body.data.brands.map((b) => b.name)).toContain("Zoom");
    expect(facets.body.data.sizes).toEqual(expect.arrayContaining(["M", "9"]));

    const detail = await buyer.get(`/api/v1/products/${p.slug}`).expect(200);
    expect(detail.body.data.store.name).toMatch(/Store/);
    await buyer.get("/api/v1/products/does-not-exist").expect(404);
  });
});

describe("cart & checkout", () => {
  it("re-prices from DB, applies coupons, and places a COD order that decrements stock", async () => {
    const { p, v, buyer, addressId, s } = await setup();
    await Coupon.create({ code: "SAVE10", type: "percent", value: 10, maxDiscount: 20000 });
    await buyer.post("/api/v1/cart/items").send({ productId: p._id, variantId: v._id, qty: 2 }).expect(200);
    await buyer.post("/api/v1/cart/items").send({ productId: p._id, variantId: v._id, qty: 9 }).expect(409); // over stock
    await buyer.post("/api/v1/cart/coupon").send({ code: "SAVE10" }).expect(200);
    const quote = await buyer.post("/api/v1/checkout/quote").send({ paymentMethod: "cod" }).expect(200);
    expect(quote.body.data.pricing).toMatchObject({ subtotal: 100000, discount: 10000, shipping: 0, codFee: 2900, total: 92900 });

    const order = await buyer.post("/api/v1/orders").send({ addressId, paymentMethod: "cod" }).expect(201);
    expect(order.body.data.status).toBe("confirmed");
    expect(order.body.data.invoiceNumber).toMatch(/^INV-/);
    expect((await Product.findById(p._id)).variants[0].stock).toBe(3);
    expect((await buyer.get("/api/v1/cart")).body.data.items).toHaveLength(0);

    // Seller cannot buy own product
    await s.post("/api/v1/cart/items").send({ productId: p._id, variantId: v._id, qty: 1 }).expect(400);

    // Coupon is single-use per user
    await buyer.post("/api/v1/cart/items").send({ productId: p._id, variantId: v._id, qty: 1 });
    const again = await buyer.post("/api/v1/cart/coupon").send({ code: "SAVE10" }).expect(400);
    expect(again.body.error.message).toMatch(/already used/);
  });

  it("never oversells under concurrent checkouts", async () => {
    const { p, v } = await setup(1);
    const buyers = await Promise.all([shopper(), shopper(), shopper()]);
    for (const b of buyers) {
      b.addressId = await addAddress(b);
      await b.post("/api/v1/cart/items").send({ productId: p._id, variantId: v._id, qty: 1 }).expect(200);
    }
    const results = await Promise.all(buyers.map((b) => b.post("/api/v1/orders").send({ addressId: b.addressId, paymentMethod: "cod" })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(2);
    expect((await Product.findById(p._id)).variants[0].stock).toBe(0);
  });

  it("pays online through the gateway (mock), verifies signature, and rejects forged signatures", async () => {
    const { p, v, buyer, addressId } = await setup();
    await buyer.post("/api/v1/cart/items").send({ productId: p._id, variantId: v._id, qty: 1 });
    const order = (await buyer.post("/api/v1/orders").send({ addressId, paymentMethod: "online" }).expect(201)).body.data;
    expect(order.status).toBe("pending_payment");

    const init = (await buyer.post(`/api/v1/payments/${order._id}/initiate`).expect(200)).body.data;
    expect(init.amount).toBe(order.pricing.total);
    await buyer
      .post(`/api/v1/payments/${order._id}/verify`)
      .send({ providerOrderId: init.providerOrderId, providerPaymentId: "pay_x", signature: "forged" })
      .expect(400);

    const sim = (await buyer.post(`/api/v1/payments/${order._id}/mock-complete`).send({ outcome: "success" }).expect(200)).body.data;
    const paid = await buyer.post(`/api/v1/payments/${order._id}/verify`).send(sim).expect(200);
    expect(paid.body.data.payment.status).toBe("paid");
    expect(paid.body.data.status).toBe("confirmed");
    // idempotent
    await buyer.post(`/api/v1/payments/${order._id}/verify`).send(sim).expect(200);
  });

  it("accepts signed webhooks once and ignores duplicates", async () => {
    const { p, v, buyer, addressId } = await setup();
    await buyer.post("/api/v1/cart/items").send({ productId: p._id, variantId: v._id, qty: 1 });
    const order = (await buyer.post("/api/v1/orders").send({ addressId, paymentMethod: "online" })).body.data;
    const init = (await buyer.post(`/api/v1/payments/${order._id}/initiate`)).body.data;
    const body = JSON.stringify({ id: "evt_1", event: "payment.captured", payload: { payment: { entity: { id: "pay_wh", order_id: init.providerOrderId } } } });
    const send = (sig) => request(app).post("/api/v1/payments/webhooks/mock").set("Content-Type", "application/json").set("x-mock-signature", sig).send(body);
    await send("bad").expect(400);
    await send(payments.mockWebhookSign(body)).expect(200);
    const dup = await send(payments.mockWebhookSign(body)).expect(200);
    expect(dup.body.duplicate).toBe(true);
    expect((await Order.findById(order._id)).payment.status).toBe("paid");
  });

  it("expires unpaid orders and releases stock", async () => {
    const { p, v, buyer, addressId } = await setup();
    await buyer.post("/api/v1/cart/items").send({ productId: p._id, variantId: v._id, qty: 2 });
    const order = (await buyer.post("/api/v1/orders").send({ addressId, paymentMethod: "online" })).body.data;
    expect((await Product.findById(p._id)).variants[0].stock).toBe(3);
    await Order.updateOne({ _id: order._id }, { expiresAt: new Date(Date.now() - 1000) });
    await expireUnpaidOrders();
    expect((await Order.findById(order._id)).status).toBe("cancelled");
    expect((await Product.findById(p._id)).variants[0].stock).toBe(5);
  });

  it("cancels a paid order, restocks, and refunds", async () => {
    const { p, v, buyer, addressId } = await setup();
    await buyer.post("/api/v1/cart/items").send({ productId: p._id, variantId: v._id, qty: 1 });
    const order = (await buyer.post("/api/v1/orders").send({ addressId, paymentMethod: "online" })).body.data;
    await buyer.post(`/api/v1/payments/${order._id}/initiate`);
    const sim = (await buyer.post(`/api/v1/payments/${order._id}/mock-complete`).send({ outcome: "success" })).body.data;
    await buyer.post(`/api/v1/payments/${order._id}/verify`).send(sim).expect(200);
    const res = await buyer.post(`/api/v1/orders/${order._id}/cancel`).send({}).expect(200);
    expect(res.body.data.status).toBe("cancelled");
    expect(res.body.data.payment.status).toBe("refunded");
    expect((await Product.findById(p._id)).variants[0].stock).toBe(5);
  });
});

describe("seller security & fulfilment", () => {
  it("a seller cannot touch another seller's products (IDOR regression)", async () => {
    const { p } = await setup();
    const other = await seller();
    await other.delete(`/api/v1/seller/products/${p._id}`).expect(404);
    await other.patch(`/api/v1/seller/products/${p._id}/stock`).send({ variantId: p.variants[0]._id, stock: 0 }).expect(404);
    expect(await Product.exists({ _id: p._id })).toBeTruthy();
  });

  it("sellers cannot set ratings and unapproved users cannot sell", async () => {
    const s = await seller();
    const cat = await category();
    const body = {
      name: "Honest Kettle",
      description: "Electric kettle 1.5 litre with auto shut-off feature.",
      categoryId: String(cat._id),
      images: [{ url: "https://example.com/k.jpg" }],
      variants: [{ sku: "K1", price: 99900, mrp: 129900, stock: 10 }],
      rating: { avg: 5, count: 999 },
      averageRating: 5,
    };
    const created = await s.post("/api/v1/seller/products").send(body).expect(201);
    expect(created.body.data.rating.avg).toBe(0);
    expect(created.body.data.status).toBe("draft");
    const live = await s.post(`/api/v1/seller/products/${created.body.data._id}/submit`).expect(200);
    expect(live.body.data.status).toBe("published");

    const buyer = await shopper();
    await buyer.post("/api/v1/seller/products").send(body).expect(403);
  });

  it("ships, delivers, credits the ledger, and processes a return refund to wallet", async () => {
    const { s, p, v, buyer, addressId } = await setup();
    await buyer.post("/api/v1/cart/items").send({ productId: p._id, variantId: v._id, qty: 1 });
    const order = (await buyer.post("/api/v1/orders").send({ addressId, paymentMethod: "cod" })).body.data;
    const itemId = order.items[0]._id;
    const url = `/api/v1/seller/orders/${order._id}/items/${itemId}`;
    await s.patch(url).send({ status: "shipped" }).expect(400); // must pack first
    await s.patch(url).send({ status: "packed" }).expect(200);
    await s.patch(url).send({ status: "shipped" }).expect(400); // tracking required
    await s.patch(url).send({ status: "shipped", tracking: { carrier: "Delhivery", trackingNumber: "DL123" } }).expect(200);
    await s.patch(url).send({ status: "delivered" }).expect(200);

    const delivered = await Order.findById(order._id);
    expect(delivered.status).toBe("delivered");
    expect(delivered.payment.status).toBe("paid"); // COD collected
    const ledger = await LedgerEntry.find({ seller: s.user._id });
    expect(ledger.map((l) => l.type).sort()).toEqual(["commission", "sale"]);

    // Reviews only after delivery
    await buyer.post(`/api/v1/products/${p._id}/reviews`).send({ rating: 4, comment: "Nice" }).expect(201);
    expect((await Product.findById(p._id)).rating.avg).toBe(4);

    const rr = await buyer.post("/api/v1/returns").send({ orderId: order._id, itemId, reason: "damaged" }).expect(201);
    await s.patch(`/api/v1/seller/returns/${rr.body.data._id}`).send({ action: "receive" }).expect(400); // approve first
    await s.patch(`/api/v1/seller/returns/${rr.body.data._id}`).send({ action: "approve" }).expect(200);
    const done = await s.patch(`/api/v1/seller/returns/${rr.body.data._id}`).send({ action: "receive" }).expect(200);
    expect(done.body.data.status).toBe("refunded");
    expect((await User.findById(buyer.user._id)).walletBalance).toBe(50000); // COD refunds go to wallet
    expect((await Product.findById(p._id)).variants[0].stock).toBe(5);
  });
});

describe("admin", () => {
  it("is admin-only, approves sellers and moderates products", async () => {
    const buyer = await shopper();
    await buyer.get("/api/v1/admin/stats").expect(403);
    const a = await admin();
    const stats = await a.get("/api/v1/admin/stats").expect(200);
    expect(stats.body.data.kpis).toHaveProperty("gmv");

    const applicant = await shopper();
    await applicant
      .post("/api/v1/seller/apply")
      .send({
        storeName: "Crafty Corner",
        pan: "ABCDE1234F",
        bank: { accountHolder: "Test", accountNumber: "123456789012", ifsc: "HDFC0001234" },
        pickupAddress: { line1: "Lane 1", city: "Pune", state: "Maharashtra", postalCode: "411001" },
      })
      .expect(201);
    const apps = await a.get("/api/v1/admin/sellers?status=pending").expect(200);
    const appRow = apps.body.data.find((x) => x.storeName === "Crafty Corner");
    expect(appRow.bank.accountNumberEnc).toBeUndefined(); // encrypted & never exposed
    await a.patch(`/api/v1/admin/sellers/${appRow._id}`).send({ decision: "approve" }).expect(200);
    expect((await User.findById(applicant.user._id)).role).toBe("seller");

    // admin cannot demote self
    await a.patch(`/api/v1/admin/users/${a.user._id}`).send({ role: "user" }).expect(400);
  });

  it("does not echo PAN or encrypted bank data from a seller application", async () => {
    const applicant = await shopper();
    const res = await applicant
      .post("/api/v1/seller/apply")
      .send({
        storeName: "Leaky Store",
        pan: "ABCDE1234F",
        bank: { accountHolder: "Test", accountNumber: "123456789012", ifsc: "HDFC0001234" },
        pickupAddress: { line1: "Lane 1", city: "Pune", state: "Maharashtra", postalCode: "411001" },
      })
      .expect(201);
    expect(res.body.data.pan).toBeUndefined();
    expect(res.body.data.bank.accountNumberEnc).toBeUndefined();
    expect(res.body.data.bank.accountLast4).toBe("9012");
  });

  it("suspending hides a seller's products and reinstating re-lists them", async () => {
    const { s, p } = await setup();
    const a = await admin();
    const profile = (await a.get("/api/v1/admin/sellers?status=approved").expect(200)).body.data.find((x) => String(x.user._id) === String(s.user._id));
    await a.patch(`/api/v1/admin/sellers/${profile._id}`).send({ decision: "suspend", notes: "KYC review" }).expect(200);
    expect((await Product.findById(p._id)).status).toBe("archived");
    await a.patch(`/api/v1/admin/sellers/${profile._id}`).send({ decision: "reinstate" }).expect(200);
    expect((await Product.findById(p._id)).status).toBe("published");
  });

  it("validates coupon edits against the merged coupon", async () => {
    const a = await admin();
    const c = (await a.post("/api/v1/admin/coupons").send({ code: "PCT20", type: "percent", value: 20 }).expect(201)).body.data;
    await a.put(`/api/v1/admin/coupons/${c._id}`).send({ value: 150 }).expect(422);
    await a.put(`/api/v1/admin/coupons/${c._id}`).send({ expiresAt: null }).expect(200);
  });
});
