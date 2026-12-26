import mongoose from "mongoose";
import { z } from "zod";
import { env } from "../config/env.js";
import { ApiError } from "../lib/errors.js";
import { module, zId, zPage, zImage } from "../lib/router.js";
import { cache, escapeRegex, pageMeta, paginate, send } from "../lib/util.js";
import {
  Product,
  Category,
  Review,
  Question,
  Order,
  SellerProfile,
  Banner,
  Subscriber,
  SupportTicket,
} from "../models/index.js";
import { writeLimiter } from "../middlewares/security.js";
import { checkPincode } from "../services/shipping.js";

export { checkPincode };

const m = module("/api/v1", "Catalog");
export default m;

export const CARD_FIELDS =
  "name slug brand images category priceMin priceMax mrpMax discountPercent rating totalStock isFeatured seller soldCount variants._id variants.price variants.mrp variants.stock variants.attributes variants.isActive";

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------
export async function categoryTree() {
  return cache.wrap("categories:tree", 5 * 60_000, async () => {
    const all = await Category.find({ isActive: true }).sort({ sortOrder: 1, name: 1 }).lean();
    const byParent = new Map();
    for (const c of all) {
      const k = c.parent ? String(c.parent) : "root";
      if (!byParent.has(k)) byParent.set(k, []);
      byParent.get(k).push(c);
    }
    const build = (k) =>
      (byParent.get(k) || []).map((c) => ({
        _id: c._id,
        name: c.name,
        slug: c.slug,
        image: c.image,
        description: c.description,
        attributes: c.attributes,
        children: build(String(c._id)),
      }));
    return { tree: build("root"), flat: all };
  });
}

async function descendantIds(slug) {
  const { flat } = await categoryTree();
  const root = flat.find((c) => c.slug === slug);
  if (!root) return null;
  const ids = [root._id];
  const walk = (id) =>
    flat.filter((c) => String(c.parent) === String(id)).forEach((c) => {
      ids.push(c._id);
      walk(c._id);
    });
  walk(root._id);
  return ids;
}

m.get("/categories", { summary: "Category tree" }, async (_req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  send(res, (await categoryTree()).tree);
});

m.get("/categories/:slug", { summary: "Category with breadcrumbs and children", params: z.object({ slug: z.string().max(100) }) }, async (req, res) => {
  const { flat } = await categoryTree();
  const cat = flat.find((c) => c.slug === req.valid.params.slug);
  if (!cat) throw ApiError.notFound("Category not found");
  const breadcrumbs = [];
  let cur = cat;
  while (cur) {
    breadcrumbs.unshift({ name: cur.name, slug: cur.slug });
    cur = cur.parent ? flat.find((c) => String(c._id) === String(cur.parent)) : null;
  }
  const children = flat.filter((c) => String(c.parent) === String(cat._id)).map(({ _id, name, slug, image }) => ({ _id, name, slug, image }));
  send(res, { ...cat, breadcrumbs, children });
});

// ---------------------------------------------------------------------------
// Product listing / search
// ---------------------------------------------------------------------------
const listQuery = z.object({
  ...zPage,
  q: z.string().trim().max(100).optional(),
  category: z.string().max(100).optional(),
  brand: z.string().max(300).optional(), // comma separated
  minPrice: z.coerce.number().int().min(0).optional(), // paise
  maxPrice: z.coerce.number().int().min(0).optional(),
  rating: z.coerce.number().min(0).max(5).optional(),
  discount: z.coerce.number().min(0).max(100).optional(),
  inStock: z.enum(["true", "false"]).optional(),
  size: z.string().max(200).optional(),
  color: z.string().max(200).optional(),
  store: z.string().max(100).optional(),
  featured: z.enum(["true", "false"]).optional(),
  ids: z.string().max(2000).optional(), // comma separated product ids (recently viewed, compare)
  sort: z.enum(["relevance", "newest", "price_asc", "price_desc", "popular", "rating", "discount"]).optional(),
});

async function buildFilter(q, { skipBrand = false } = {}) {
  const filter = { status: "published" };
  if (q.q) filter.$text = { $search: q.q };
  if (q.category) {
    const ids = await descendantIds(q.category);
    if (!ids) return null;
    filter.category = { $in: ids };
  }
  if (q.brand && !skipBrand) filter.brand = { $in: q.brand.split(",").map((b) => b.trim()).filter(Boolean) };
  if (q.minPrice != null || q.maxPrice != null) {
    filter.priceMin = {};
    if (q.minPrice != null) filter.priceMin.$gte = q.minPrice;
    if (q.maxPrice != null) filter.priceMin.$lte = q.maxPrice;
  }
  if (q.rating) filter["rating.avg"] = { $gte: q.rating };
  if (q.discount) filter.discountPercent = { $gte: q.discount };
  if (q.inStock === "true") filter.totalStock = { $gt: 0 };
  if (q.size) filter["variants.attributes.size"] = { $in: q.size.split(",") };
  if (q.color) filter["variants.attributes.color"] = { $in: q.color.split(",") };
  if (q.featured === "true") filter.isFeatured = true;
  if (q.ids) filter._id = { $in: q.ids.split(",").filter((id) => mongoose.isValidObjectId(id)).slice(0, 50) };
  if (q.store) {
    const sp = await SellerProfile.findOne({ slug: q.store, kycStatus: "approved" }).select("user").lean();
    if (!sp) return null;
    filter.seller = sp.user;
  }
  return filter;
}

const SORTS = {
  newest: { publishedAt: -1 },
  price_asc: { priceMin: 1 },
  price_desc: { priceMin: -1 },
  popular: { soldCount: -1, "rating.count": -1 },
  rating: { "rating.avg": -1, "rating.count": -1 },
  discount: { discountPercent: -1 },
};

export async function attachStores(products) {
  const sellerIds = [...new Set(products.map((p) => String(p.seller)))];
  const profiles = await SellerProfile.find({ user: { $in: sellerIds } }).select("user storeName slug rating").lean();
  const byUser = new Map(profiles.map((p) => [String(p.user), { name: p.storeName, slug: p.slug, rating: p.rating }]));
  return products.map((p) => ({ ...p, store: byUser.get(String(p.seller)) || null }));
}

m.get("/products", { summary: "Search & filter published products", query: listQuery }, async (req, res) => {
  const q = req.valid.query;
  const pg = paginate(q);
  const filter = await buildFilter(q);
  if (!filter) return send(res, [], { meta: pageMeta(pg, 0) });
  let sort = SORTS[q.sort] || (q.q ? { score: { $meta: "textScore" } } : { isFeatured: -1, soldCount: -1, publishedAt: -1 });
  const projection = q.q ? { score: { $meta: "textScore" } } : {};
  let [items, total] = await Promise.all([
    Product.find(filter, projection).select(CARD_FIELDS).sort(sort).skip(pg.skip).limit(pg.limit).lean(),
    Product.countDocuments(filter),
  ]);
  // Fallback to prefix/partial matching when full-text search finds nothing ("shir" -> "shirt")
  if (q.q && total === 0) {
    delete filter.$text;
    const rx = new RegExp(escapeRegex(q.q), "i");
    filter.$or = [{ name: rx }, { brand: rx }, { tags: rx }];
    sort = SORTS[q.sort] || { soldCount: -1 };
    [items, total] = await Promise.all([
      Product.find(filter).select(CARD_FIELDS).sort(sort).skip(pg.skip).limit(pg.limit).lean(),
      Product.countDocuments(filter),
    ]);
  }
  send(res, await attachStores(items), { meta: pageMeta(pg, total) });
});

m.get("/products/facets", { summary: "Filter facets (brands, price range, sizes, colors) for a listing", query: listQuery }, async (req, res) => {
  const filter = await buildFilter(req.valid.query, { skipBrand: true });
  if (!filter) return send(res, { brands: [], price: { min: 0, max: 0 }, sizes: [], colors: [] });
  const [r] = await Product.aggregate([
    { $match: filter },
    {
      $facet: {
        brands: [{ $match: { brand: { $nin: [null, ""] } } }, { $group: { _id: "$brand", count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 30 }],
        price: [{ $group: { _id: null, min: { $min: "$priceMin" }, max: { $max: "$priceMin" } } }],
        sizes: [{ $unwind: "$variants" }, { $group: { _id: "$variants.attributes.size" } }, { $match: { _id: { $ne: null } } }],
        colors: [{ $unwind: "$variants" }, { $group: { _id: "$variants.attributes.color" } }, { $match: { _id: { $ne: null } } }],
      },
    },
  ]);
  send(res, {
    brands: r.brands.map((b) => ({ name: b._id, count: b.count })),
    price: { min: r.price[0]?.min || 0, max: r.price[0]?.max || 0 },
    sizes: r.sizes.map((s) => s._id).sort(),
    colors: r.colors.map((c) => c._id).sort(),
  });
});

m.get("/products/suggest", { summary: "Autocomplete suggestions", query: z.object({ q: z.string().trim().min(1).max(60) }) }, async (req, res) => {
  const rx = new RegExp(`^${escapeRegex(req.valid.query.q)}|\\s${escapeRegex(req.valid.query.q)}`, "i");
  const [products, brands, { flat }] = await Promise.all([
    Product.find({ status: "published", name: rx }).select("name slug images priceMin").sort({ soldCount: -1 }).limit(6).lean(),
    Product.distinct("brand", { status: "published", brand: rx }),
    categoryTree(),
  ]);
  const categories = flat.filter((c) => rx.test(c.name)).slice(0, 4).map((c) => ({ name: c.name, slug: c.slug }));
  send(res, {
    products: products.map((p) => ({ name: p.name, slug: p.slug, image: p.images?.[0]?.url, price: p.priceMin })),
    brands: brands.slice(0, 4),
    categories,
  });
});

m.get("/products/:slug", { summary: "Product detail by slug", params: z.object({ slug: z.string().max(120) }) }, async (req, res) => {
  const product = await Product.findOne({ slug: req.valid.params.slug, status: "published" })
    .select("-viewCount -aiSummary -rejectionReason -__v")
    .populate("category", "name slug parent returnable returnWindowDays")
    .lean();
  if (!product) throw ApiError.notFound("Product not found");
  Product.updateOne({ _id: product._id }, { $inc: { viewCount: 1 } }).catch(() => {});
  const [withStore] = await attachStores([product]);
  delete withStore.seller; // the store object is the public seller identity
  const { flat } = await categoryTree();
  const breadcrumbs = [];
  let cur = flat.find((c) => String(c._id) === String(product.category?._id));
  while (cur) {
    breadcrumbs.unshift({ name: cur.name, slug: cur.slug });
    cur = cur.parent ? flat.find((c) => String(c._id) === String(cur.parent)) : null;
  }
  res.set("Cache-Control", "public, max-age=30");
  send(res, { ...withStore, breadcrumbs });
});

m.get("/products/:id/related", { summary: "Related products + frequently bought together", params: z.object({ id: zId }) }, async (req, res) => {
  const product = await Product.findById(req.valid.params.id).select("category brand").lean();
  if (!product) throw ApiError.notFound("Product not found");
  const pid = product._id;
  const [similar, fbt] = await Promise.all([
    Product.find({ status: "published", _id: { $ne: pid }, category: product.category }).select(CARD_FIELDS).sort({ soldCount: -1 }).limit(10).lean(),
    Order.aggregate([
      { $match: { "items.product": pid, status: { $nin: ["cancelled", "payment_failed", "pending_payment"] } } },
      { $sort: { createdAt: -1 } },
      { $limit: 500 },
      { $unwind: "$items" },
      { $match: { "items.product": { $ne: pid } } },
      { $group: { _id: "$items.product", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 4 },
    ]),
  ]);
  const fbtProducts = await Product.find({ _id: { $in: fbt.map((f) => f._id) }, status: "published" }).select(CARD_FIELDS).lean();
  send(res, { similar: await attachStores(similar), frequentlyBoughtTogether: await attachStores(fbtProducts) });
});

// ---------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------
export async function recomputeRating(productId) {
  const pid = new mongoose.Types.ObjectId(String(productId));
  const rows = await Review.aggregate([
    { $match: { product: pid, status: "published" } },
    { $group: { _id: "$rating", n: { $sum: 1 } } },
  ]);
  const dist = [0, 0, 0, 0, 0];
  for (const r of rows) dist[r._id - 1] = r.n;
  const count = dist.reduce((a, b) => a + b, 0);
  const avg = count ? Math.round((dist.reduce((s, n, i) => s + n * (i + 1), 0) / count) * 10) / 10 : 0;
  const p = await Product.findByIdAndUpdate(pid, { rating: { avg, count, dist } }, { returnDocument: "after" }).select("seller").lean();
  if (p) {
    const [s] = await Product.aggregate([
      { $match: { seller: p.seller, "rating.count": { $gt: 0 } } },
      { $group: { _id: null, sum: { $sum: { $multiply: ["$rating.avg", "$rating.count"] } }, count: { $sum: "$rating.count" } } },
    ]);
    await SellerProfile.updateOne({ user: p.seller }, { rating: { avg: s ? Math.round((s.sum / s.count) * 10) / 10 : 0, count: s?.count || 0 } });
  }
}

m.get(
  "/products/:id/reviews",
  {
    auth: "optional",
    summary: "Product reviews (votedHelpful is set for the signed-in user)",
    params: z.object({ id: zId }),
    query: z.object({ ...zPage, sort: z.enum(["recent", "helpful", "rating_high", "rating_low"]).optional(), rating: z.coerce.number().int().min(1).max(5).optional(), withImages: z.enum(["true"]).optional() }),
  },
  async (req, res) => {
    const q = req.valid.query;
    const pg = paginate(q);
    const filter = { product: req.valid.params.id, status: "published" };
    if (q.rating) filter.rating = q.rating;
    if (q.withImages) filter["images.0"] = { $exists: true };
    const sort = { recent: { createdAt: -1 }, helpful: { helpfulCount: -1, createdAt: -1 }, rating_high: { rating: -1 }, rating_low: { rating: 1 } }[q.sort || "helpful"];
    const [items, total] = await Promise.all([
      Review.find(filter).sort(sort).skip(pg.skip).limit(pg.limit).populate("user", "fullName avatar").lean(),
      Review.countDocuments(filter),
    ]);
    let voted = new Set();
    if (req.user && items.length) {
      const mine = await Review.find({ _id: { $in: items.map((r) => r._id) }, helpfulVoters: req.user._id }).select("_id").lean();
      voted = new Set(mine.map((r) => String(r._id)));
    }
    send(res, items.map((r) => ({ ...r, votedHelpful: voted.has(String(r._id)), mine: String(r.user?._id) === String(req.user?._id) })), { meta: pageMeta(pg, total) });
  }
);

const reviewBody = z.object({
  rating: z.coerce.number().int().min(1).max(5),
  title: z.string().trim().max(120).optional(),
  comment: z.string().trim().max(3000).optional(),
  images: z.array(zImage).max(5).optional(),
});

m.post(
  "/products/:id/reviews",
  { auth: true, summary: "Write a review (verified buyers only)", params: z.object({ id: zId }), body: reviewBody, middleware: [writeLimiter] },
  async (req, res) => {
    const productId = req.valid.params.id;
    const order = await Order.findOne({ user: req.user._id, items: { $elemMatch: { product: productId, status: { $in: ["delivered", "return_requested", "returned", "refunded"] } } } })
      .select("_id")
      .lean();
    if (!order) throw ApiError.forbidden("You can review products you have received", { code: "NOT_VERIFIED_BUYER" });
    if (await Review.exists({ product: productId, user: req.user._id })) {
      throw ApiError.conflict("You have already reviewed this product. Edit your existing review instead.", { code: "ALREADY_REVIEWED" });
    }
    const review = await Review.create({ ...req.valid.body, product: productId, user: req.user._id, order: order._id, verifiedPurchase: true });
    await recomputeRating(productId);
    send(res, review, { status: 201, message: "Thanks for your review!" });
  }
);

m.put("/reviews/:id", { auth: true, summary: "Edit my review", params: z.object({ id: zId }), body: reviewBody }, async (req, res) => {
  const review = await Review.findOneAndUpdate({ _id: req.valid.params.id, user: req.user._id }, req.valid.body, { returnDocument: "after" });
  if (!review) throw ApiError.notFound("Review not found");
  await recomputeRating(review.product);
  send(res, review);
});

m.delete("/reviews/:id", { auth: true, summary: "Delete my review", params: z.object({ id: zId }) }, async (req, res) => {
  const review = await Review.findOneAndDelete({ _id: req.valid.params.id, user: req.user._id });
  if (!review) throw ApiError.notFound("Review not found");
  await recomputeRating(review.product);
  send(res, null, { message: "Review deleted" });
});

m.post("/reviews/:id/helpful", { auth: true, summary: "Toggle 'helpful' vote", params: z.object({ id: zId }) }, async (req, res) => {
  const id = req.valid.params.id;
  const uid = req.user._id;
  const added = await Review.updateOne({ _id: id, helpfulVoters: { $ne: uid } }, { $addToSet: { helpfulVoters: uid }, $inc: { helpfulCount: 1 } });
  if (!added.modifiedCount) await Review.updateOne({ _id: id, helpfulVoters: uid }, { $pull: { helpfulVoters: uid }, $inc: { helpfulCount: -1 } });
  const r = await Review.findById(id).select("helpfulCount").lean();
  send(res, { helpfulCount: r?.helpfulCount ?? 0, voted: Boolean(added.modifiedCount) });
});

m.post("/reviews/:id/report", { auth: true, summary: "Report an abusive review", params: z.object({ id: zId }) }, async (req, res) => {
  const r = await Review.findByIdAndUpdate(req.valid.params.id, { $inc: { reports: 1 } }, { returnDocument: "after" });
  if (r && r.reports >= 5) await Review.updateOne({ _id: r._id }, { status: "hidden" }); // auto-hide pending moderation
  send(res, null, { message: "Thanks, our team will take a look" });
});

// ---------------------------------------------------------------------------
// Questions & answers
// ---------------------------------------------------------------------------
m.get("/products/:id/questions", { summary: "Product Q&A", params: z.object({ id: zId }), query: z.object(zPage) }, async (req, res) => {
  const pg = paginate(req.valid.query);
  const filter = { product: req.valid.params.id, status: "published" };
  const [items, total] = await Promise.all([
    Question.find(filter).sort({ "answers.0": -1, createdAt: -1 }).skip(pg.skip).limit(pg.limit).populate("user", "fullName").populate("answers.user", "fullName").lean(),
    Question.countDocuments(filter),
  ]);
  send(res, items, { meta: pageMeta(pg, total) });
});

m.post(
  "/products/:id/questions",
  { auth: true, summary: "Ask a question", params: z.object({ id: zId }), body: z.object({ question: z.string().trim().min(5).max(500) }), middleware: [writeLimiter] },
  async (req, res) => {
    if (!(await Product.exists({ _id: req.valid.params.id, status: "published" }))) throw ApiError.notFound("Product not found");
    const q = await Question.create({ product: req.valid.params.id, user: req.user._id, question: req.valid.body.question });
    send(res, q, { status: 201 });
  }
);

m.post(
  "/questions/:id/answers",
  { auth: true, summary: "Answer a question", params: z.object({ id: zId }), body: z.object({ text: z.string().trim().min(2).max(1000) }), middleware: [writeLimiter] },
  async (req, res) => {
    const q = await Question.findById(req.valid.params.id);
    if (!q) throw ApiError.notFound("Question not found");
    const product = await Product.findById(q.product).select("seller").lean();
    q.answers.push({ user: req.user._id, text: req.valid.body.text, isSeller: String(product?.seller) === String(req.user._id) });
    await q.save();
    send(res, q, { status: 201 });
  }
);

// ---------------------------------------------------------------------------
// Stores, CMS, newsletter, support, shipping, sitemap
// ---------------------------------------------------------------------------
m.get("/stores/:slug", { summary: "Public seller storefront", params: z.object({ slug: z.string().max(100) }) }, async (req, res) => {
  const store = await SellerProfile.findOne({ slug: req.valid.params.slug, kycStatus: "approved" })
    .select("storeName slug description logo banner rating createdAt user supportEmail")
    .lean();
  if (!store) throw ApiError.notFound("Store not found");
  const productCount = await Product.countDocuments({ seller: store.user, status: "published" });
  delete store.user;
  send(res, { ...store, productCount });
});

m.get("/cms/home", { summary: "Home page content (banners & product rails)" }, async (_req, res) => {
  const data = await cache.wrap("cms:home", 60_000, async () => {
    const now = new Date();
    const live = { isActive: true, $and: [{ $or: [{ startsAt: null }, { startsAt: { $lte: now } }] }, { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] }] };
    const pub = { status: "published" };
    const [banners, featured, newArrivals, bestSellers, deals, { tree }] = await Promise.all([
      Banner.find(live).sort({ placement: 1, sortOrder: 1 }).lean(),
      Product.find({ ...pub, isFeatured: true }).select(CARD_FIELDS).sort({ soldCount: -1 }).limit(12).lean(),
      Product.find(pub).select(CARD_FIELDS).sort({ publishedAt: -1 }).limit(12).lean(),
      Product.find(pub).select(CARD_FIELDS).sort({ soldCount: -1 }).limit(12).lean(),
      Product.find({ ...pub, discountPercent: { $gte: 10 } }).select(CARD_FIELDS).sort({ discountPercent: -1 }).limit(12).lean(),
      categoryTree(),
    ]);
    return {
      banners: {
        hero: banners.filter((b) => b.placement === "hero"),
        offer: banners.filter((b) => b.placement === "offer"),
        sidebar: banners.filter((b) => b.placement === "sidebar"),
      },
      categories: tree.map(({ _id, name, slug, image }) => ({ _id, name, slug, image })),
      featured: await attachStores(featured),
      newArrivals: await attachStores(newArrivals),
      bestSellers: await attachStores(bestSellers),
      deals: await attachStores(deals),
    };
  });
  res.set("Cache-Control", "public, max-age=60");
  send(res, data);
});

m.post(
  "/newsletter/subscribe",
  { summary: "Subscribe to newsletter", body: z.object({ email: z.string().trim().toLowerCase().email(), source: z.string().max(40).optional() }), middleware: [writeLimiter] },
  async (req, res) => {
    await Subscriber.updateOne({ email: req.valid.body.email }, { $set: { status: "subscribed", source: req.valid.body.source || "footer" } }, { upsert: true });
    send(res, null, { message: "You're subscribed!" });
  }
);

m.post("/newsletter/unsubscribe", { summary: "Unsubscribe", body: z.object({ email: z.string().trim().toLowerCase().email() }) }, async (req, res) => {
  await Subscriber.updateOne({ email: req.valid.body.email }, { status: "unsubscribed" });
  send(res, null, { message: "You have been unsubscribed" });
});

m.post(
  "/support/tickets",
  {
    auth: "optional",
    summary: "Contact support",
    middleware: [writeLimiter],
    body: z.object({
      name: z.string().trim().min(2).max(100),
      email: z.string().trim().toLowerCase().email(),
      subject: z.string().trim().min(3).max(200),
      message: z.string().trim().min(10).max(5000),
      orderNumber: z.string().trim().max(40).optional(),
    }),
  },
  async (req, res) => {
    const { orderNumber, ...rest } = req.valid.body;
    const order = orderNumber && req.user ? await Order.findOne({ orderNumber, user: req.user._id }).select("_id").lean() : null;
    const t = await SupportTicket.create({ ...rest, user: req.user?._id, order: order?._id });
    send(res, { ticketId: t._id }, { status: 201, message: "We've received your message and will reply within 24 hours" });
  }
);

m.get("/support/tickets", { auth: true, summary: "My support tickets" }, async (req, res) => {
  send(res, await SupportTicket.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(50).lean());
});

m.get("/shipping/check", { summary: "Pincode serviceability & delivery estimate", query: z.object({ pincode: z.string().trim().max(10) }) }, (req, res) => {
  send(res, checkPincode(req.valid.query.pincode));
});

m.get("/sitemap.xml", { summary: "XML sitemap for search engines" }, async (_req, res) => {
  const xml = await cache.wrap("sitemap", 3600_000, async () => {
    const [products, { flat }, stores] = await Promise.all([
      Product.find({ status: "published" }).select("slug updatedAt").sort({ updatedAt: -1 }).limit(45000).lean(),
      categoryTree(),
      SellerProfile.find({ kycStatus: "approved" }).select("slug updatedAt").lean(),
    ]);
    const u = (loc, lastmod, priority) =>
      `<url><loc>${env.FRONTEND_URL}${loc}</loc>${lastmod ? `<lastmod>${new Date(lastmod).toISOString().slice(0, 10)}</lastmod>` : ""}<priority>${priority}</priority></url>`;
    return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[
      u("/", null, "1.0"),
      ...flat.map((c) => u(`/category/${c.slug}`, c.updatedAt, "0.8")),
      ...products.map((p) => u(`/product/${p.slug}`, p.updatedAt, "0.9")),
      ...stores.map((s) => u(`/store/${s.slug}`, s.updatedAt, "0.5")),
    ].join("")}</urlset>`;
  });
  res.type("application/xml").send(xml);
});
