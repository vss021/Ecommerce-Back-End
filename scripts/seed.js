/**
 * Seeds a demo marketplace: admin, sellers, buyer, categories, products, banners, coupons,
 * a delivered order and reviews.  Usage:  npm run seed   (add --reset to wipe first)
 *
 * Refuses to run against NODE_ENV=production.
 */
import mongoose from "mongoose";
import { env } from "../src/config/env.js";
import { connectDB } from "../src/config/db.js";
import {
  User,
  Category,
  Product,
  SellerProfile,
  Banner,
  Coupon,
  Order,
  Review,
  Address,
} from "../src/models/index.js";
import { slugify } from "../src/lib/util.js";

if (env.isProd) {
  console.error("Refusing to seed a production database");
  process.exit(1);
}

const img = (seed, w = 800, h = 800) => `https://picsum.photos/seed/${seed}/${w}/${h}`;
const rs = (rupees) => Math.round(rupees * 100);

const CATEGORIES = [
  { name: "Fashion", children: ["Men's Clothing", "Women's Clothing", "Kids Wear"], attributes: [{ name: "size", values: ["XS", "S", "M", "L", "XL"] }] },
  { name: "Electronics", children: ["Mobiles", "Laptops", "Audio"], returnWindowDays: 7 },
  { name: "Footwear", children: ["Sports Shoes", "Casual Shoes"], attributes: [{ name: "size", values: ["6", "7", "8", "9", "10"] }] },
  { name: "Home & Kitchen", children: ["Cookware", "Decor"] },
  { name: "Beauty", children: ["Skincare", "Haircare"], returnable: false },
  { name: "Groceries", children: ["Snacks", "Beverages"], returnable: false },
];

const PRODUCTS = [
  ["Men's Clothing", "Classic Cotton Crew T-Shirt", "Urbanwear", 499, 899, 5, { sizes: ["S", "M", "L", "XL"], colors: ["Black", "White", "Navy"] }],
  ["Men's Clothing", "Slim Fit Stretch Denim Jeans", "Urbanwear", 1299, 2499, 12, { sizes: ["30", "32", "34", "36"] }],
  ["Men's Clothing", "Quilted Winter Puffer Jacket", "NorthPeak", 2999, 5999, 12, { sizes: ["M", "L", "XL"], colors: ["Olive", "Black"] }],
  ["Women's Clothing", "Floral Print Maxi Dress", "Saanjh", 1499, 2999, 5, { sizes: ["S", "M", "L"] }],
  ["Women's Clothing", "Banarasi Silk Saree with Blouse", "Saanjh", 3499, 6999, 5, {}],
  ["Women's Clothing", "Cotton Anarkali Kurta Set", "Saanjh", 1799, 3299, 5, { sizes: ["S", "M", "L", "XL"] }],
  ["Kids Wear", "Kids Dinosaur Hoodie", "TinyTots", 799, 1299, 5, { sizes: ["2-3Y", "4-5Y", "6-7Y"] }],
  ["Mobiles", "Nova X5 5G Smartphone (8GB/128GB)", "Nova", 18999, 22999, 18, { colors: ["Midnight", "Glacier"] }],
  ["Mobiles", "Nova Lite 4G Smartphone (4GB/64GB)", "Nova", 8999, 10999, 18, {}],
  ["Laptops", "AeroBook 14 Thin & Light Laptop", "Aero", 54990, 69990, 18, {}],
  ["Laptops", "ProStation 16 Creator Laptop", "Aero", 112990, 134990, 18, {}],
  ["Audio", "BassPods ANC Wireless Earbuds", "Sonik", 2499, 4999, 18, { colors: ["Black", "White"] }],
  ["Audio", "BoomBox Portable Bluetooth Speaker", "Sonik", 1999, 3499, 18, {}],
  ["Audio", "StudioMax Over-Ear Headphones", "Sonik", 5999, 8999, 18, {}],
  ["Sports Shoes", "Stride Pro Running Shoes", "Zoomfit", 2799, 4999, 12, { sizes: ["7", "8", "9", "10"] }],
  ["Sports Shoes", "CourtKing Badminton Shoes", "Zoomfit", 1899, 2999, 12, { sizes: ["7", "8", "9"] }],
  ["Casual Shoes", "Everyday Canvas Sneakers", "Walkr", 999, 1799, 12, { sizes: ["6", "7", "8", "9", "10"], colors: ["White", "Navy"] }],
  ["Cookware", "Tri-Ply Stainless Steel Kadai 24cm", "HomeChef", 1649, 2799, 12, {}],
  ["Cookware", "Non-Stick Cookware Set (3 pc)", "HomeChef", 1899, 3999, 12, {}],
  ["Decor", "Handcrafted Brass Diya Set", "Kalaa", 899, 1499, 12, {}],
  ["Decor", "Macrame Wall Hanging", "Kalaa", 749, 1299, 12, {}],
  ["Skincare", "Vitamin C Brightening Face Serum 30ml", "GlowLab", 549, 799, 18, {}],
  ["Skincare", "SPF 50 Matte Sunscreen 50g", "GlowLab", 399, 599, 18, {}],
  ["Haircare", "Onion & Argan Hair Oil 200ml", "Tressa", 349, 499, 18, {}],
  ["Snacks", "Roasted Makhana Peri Peri 200g", "Desi Crunch", 199, 249, 5, {}],
  ["Snacks", "Premium Mixed Dry Fruits 500g", "Desi Crunch", 649, 899, 5, {}],
  ["Beverages", "Assam Gold Tea 500g", "Chai Co.", 299, 399, 5, {}],
  ["Beverages", "Cold Brew Coffee Concentrate 250ml", "Chai Co.", 349, 450, 18, {}],
];

async function main() {
  await connectDB();
  if (process.argv.includes("--reset")) {
    await mongoose.connection.dropDatabase();
    console.log("Database reset");
  }
  if (await Product.exists({})) {
    console.log("Products already exist — run with --reset to re-seed");
    return mongoose.disconnect();
  }
  await Promise.all(Object.values(mongoose.models).map((m) => m.createIndexes()));

  const pwd = "Passw0rd!";
  const mk = (email, fullName, role) =>
    User.create({ email, fullName, role, password: pwd, phone: "9876543210", status: "active", emailVerified: true, emailVerifiedAt: new Date() });
  const admin = await mk("admin@shopsphere.dev", "Asha Admin", "admin");
  const s1 = await mk("seller@shopsphere.dev", "Ravi Traders", "seller");
  const s2 = await mk("seller2@shopsphere.dev", "Meera Crafts", "seller");
  const buyer = await mk("buyer@shopsphere.dev", "Bharat Buyer", "user");
  await Address.create({ user: buyer._id, fullName: "Bharat Buyer", phone: "9876543210", line1: "21 MI Road", city: "Jaipur", state: "Rajasthan", postalCode: "302001", isDefault: true });

  await SellerProfile.create([
    { user: s1._id, storeName: "Ravi Traders", slug: "ravi-traders", description: "Electronics, fashion and footwear at honest prices.", kycStatus: "approved", approvedAt: new Date(), autoApproveProducts: true, gstin: "08ABCDE1234F1Z5", pickupAddress: { line1: "Johari Bazaar", city: "Jaipur", state: "Rajasthan", postalCode: "302003" }, logo: img("ravi-logo", 200, 200) },
    { user: s2._id, storeName: "Meera Crafts", slug: "meera-crafts", description: "Handmade decor, ethnic wear and pantry staples.", kycStatus: "approved", approvedAt: new Date(), autoApproveProducts: true, gstin: "27ABCDE1234F1Z5", pickupAddress: { line1: "FC Road", city: "Pune", state: "Maharashtra", postalCode: "411004" }, logo: img("meera-logo", 200, 200) },
  ]);

  const catBySlugName = new Map();
  let order = 0;
  for (const c of CATEGORIES) {
    const parent = await Category.create({ name: c.name, slug: slugify(c.name), image: img(`cat-${slugify(c.name)}`, 300, 300), sortOrder: order++, attributes: c.attributes || [], returnable: c.returnable ?? true, returnWindowDays: c.returnWindowDays ?? 7 });
    for (const child of c.children) {
      const doc = await Category.create({ name: child, slug: slugify(child), parent: parent._id, image: img(`cat-${slugify(child)}`, 300, 300), attributes: c.attributes || [], returnable: c.returnable ?? true, returnWindowDays: c.returnWindowDays ?? 7 });
      catBySlugName.set(child, doc);
    }
  }

  const products = [];
  for (const [i, [catName, name, brand, price, mrp, tax, opts]] of PRODUCTS.entries()) {
    const seller = ["Decor", "Women's Clothing", "Snacks", "Beverages", "Haircare", "Skincare", "Cookware"].includes(catName) ? s2 : s1;
    const slug = slugify(name);
    const sizes = opts.sizes || [null];
    const colors = opts.colors || [null];
    const variants = [];
    for (const size of sizes) {
      for (const color of colors) {
        const attributes = {};
        if (size) attributes.size = size;
        if (color) attributes.color = color;
        variants.push({
          sku: [brand.slice(0, 3).toUpperCase(), i, size, color?.slice(0, 3).toUpperCase()].filter(Boolean).join("-"),
          attributes,
          price: rs(price),
          mrp: rs(mrp),
          stock: i % 9 === 0 && variants.length === 0 ? 2 : 10 + ((i * 7) % 40),
        });
      }
    }
    products.push(
      await Product.create({
        seller: seller._id,
        name,
        slug,
        brand,
        category: catBySlugName.get(catName)._id,
        description: `${name} by ${brand}. Carefully made with quality materials and finished for everyday use. Backed by our easy returns and fast delivery across India.`,
        highlights: ["Premium quality materials", "Easy 7-day returns", "Ships in 24 hours", `Sold by ${seller.fullName}`],
        tags: [...name.toLowerCase().split(/\s+/).filter((w) => w.length > 3).slice(0, 5), brand.toLowerCase()],
        images: [0, 1, 2].map((k) => ({ url: img(`${slug}-${k}`), alt: name })),
        variants,
        specs: [
          { key: "Brand", value: brand },
          { key: "Country of origin", value: "India" },
        ],
        hsnCode: tax === 5 ? "6109" : tax === 12 ? "6403" : "8517",
        taxRate: tax,
        status: "published",
        publishedAt: new Date(Date.now() - i * 3600_000),
        isFeatured: i % 4 === 0,
        soldCount: (i * 13) % 50,
      })
    );
  }

  await Banner.create([
    { title: "Festive Sale is Live", subtitle: "Up to 60% off on fashion & home", image: img("hero-festive", 1600, 520), link: "/search?discount=40", cta: "Shop the sale", placement: "hero", sortOrder: 0 },
    { title: "New-gen Smartphones", subtitle: "5G phones from ₹8,999", image: img("hero-phones", 1600, 520), link: "/category/mobiles", cta: "Explore", placement: "hero", sortOrder: 1 },
    { title: "Kitchen Upgrade", subtitle: "Tri-ply & non-stick essentials", image: img("hero-kitchen", 1600, 520), link: "/category/cookware", cta: "Upgrade now", placement: "hero", sortOrder: 2 },
    { title: "Audio Days", subtitle: "Flat 50% off", image: img("offer-audio", 800, 400), link: "/category/audio", placement: "offer", sortOrder: 0 },
    { title: "Run Further", subtitle: "Sports shoes from ₹1,899", image: img("offer-shoes", 800, 400), link: "/category/sports-shoes", placement: "offer", sortOrder: 1 },
    { title: "Glow Up", subtitle: "Skincare under ₹599", image: img("offer-skin", 800, 400), link: "/category/skincare", placement: "offer", sortOrder: 2 },
    { title: "Pantry Picks", subtitle: "Snacks & beverages", image: img("offer-pantry", 800, 400), link: "/category/snacks", placement: "offer", sortOrder: 3 },
  ]);

  await Coupon.create([
    { code: "WELCOME10", description: "10% off your first order (max ₹200)", type: "percent", value: 10, maxDiscount: rs(200), firstOrderOnly: true },
    { code: "FLAT100", description: "₹100 off on orders above ₹999", type: "flat", value: rs(100), minOrderValue: rs(999), perUserLimit: 3 },
  ]);

  // A delivered order + reviews so ratings, "frequently bought together" and summaries have data
  const reviewed = products.slice(0, 6);
  const items = reviewed.slice(0, 2).map((p) => ({
    product: p._id,
    variant: p.variants[0]._id,
    seller: p.seller,
    name: p.name,
    slug: p.slug,
    sku: p.variants[0].sku,
    image: p.images[0].url,
    qty: 1,
    unitPrice: p.variants[0].price,
    mrp: p.variants[0].mrp,
    lineTotal: p.variants[0].price,
    taxRate: p.taxRate,
    taxAmount: Math.round((p.variants[0].price * p.taxRate) / (100 + p.taxRate)),
    status: "delivered",
    deliveredAt: new Date(Date.now() - 2 * 86400_000),
    history: [{ status: "delivered" }],
  }));
  const subtotal = items.reduce((s, i) => s + i.lineTotal, 0);
  const demoOrder = await Order.create({
    orderNumber: "OD000000DEMO01",
    user: buyer._id,
    items,
    shippingAddress: { fullName: "Bharat Buyer", phone: "9876543210", line1: "21 MI Road", city: "Jaipur", state: "Rajasthan", postalCode: "302001", country: "India" },
    pricing: { subtotal, discount: 0, shipping: 0, codFee: 0, tax: items.reduce((s, i) => s + i.taxAmount, 0), total: subtotal },
    payment: { method: "cod", provider: "cod", status: "paid", paidAt: new Date() },
    status: "delivered",
    invoiceNumber: `INV-${new Date().getFullYear()}-000001`,
    history: [{ status: "delivered" }],
  });

  const reviewers = [buyer];
  for (let k = 0; k < 5; k++) reviewers.push(await mk(`reviewer${k}@shopsphere.dev`, `Reviewer ${k + 1}`, "user"));
  const comments = [
    [5, "Excellent quality", "Exactly as described, great finish and fast delivery."],
    [4, "Good value", "Worth the price. Packaging could be better."],
    [5, "Loved it", "Second purchase, consistent quality every time."],
    [3, "Decent", "Okay product, size runs slightly small."],
    [4, "Recommended", "Works well, delivery was a day late."],
    [2, "Not great", "Colour faded after a few washes."],
  ];
  for (const p of reviewed) {
    for (const [idx, r] of reviewers.entries()) {
      const [rating, title, comment] = comments[(idx + products.indexOf(p)) % comments.length];
      await Review.create({ product: p._id, user: r._id, order: idx === 0 ? demoOrder._id : undefined, rating, title, comment, verifiedPurchase: true });
    }
    const agg = await Review.aggregate([{ $match: { product: p._id } }, { $group: { _id: "$rating", n: { $sum: 1 } } }]);
    const dist = [0, 0, 0, 0, 0];
    agg.forEach((a) => (dist[a._id - 1] = a.n));
    const count = dist.reduce((a, b) => a + b, 0);
    await Product.updateOne({ _id: p._id }, { rating: { avg: Math.round((dist.reduce((s, n, i) => s + n * (i + 1), 0) / count) * 10) / 10, count, dist } });
  }

  console.log(`Seeded ${products.length} products in ${CATEGORIES.length} categories.
Accounts (password: ${pwd}):
  admin   admin@shopsphere.dev
  seller  seller@shopsphere.dev, seller2@shopsphere.dev
  buyer   buyer@shopsphere.dev
Coupons: WELCOME10, FLAT100`);
  void admin;
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
