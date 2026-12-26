import mongoose from "mongoose";

const { Schema } = mongoose;
const ObjectId = Schema.Types.ObjectId;

const imageSchema = new Schema({ url: { type: String, required: true }, publicId: String, alt: String }, { _id: false });

// ---------------------------------------------------------------------------
const categorySchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    slug: { type: String, required: true, unique: true },
    parent: { type: ObjectId, ref: "Category", default: null, index: true },
    description: { type: String, maxlength: 1000 },
    image: String,
    isActive: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
    returnable: { type: Boolean, default: true },
    returnWindowDays: { type: Number, default: 7, min: 0, max: 60 },
    commissionRate: { type: Number, min: 0, max: 100 }, // overrides platform default
    attributes: [{ name: String, values: [String], _id: false }], // e.g. size: [S,M,L]
    seo: { title: String, description: String },
  },
  { timestamps: true }
);
export const Category = mongoose.model("Category", categorySchema);

// ---------------------------------------------------------------------------
const variantSchema = new Schema({
  sku: { type: String, required: true, trim: true, maxlength: 64 },
  attributes: { type: Map, of: String, default: {} }, // { size: "M", color: "Black" }
  price: { type: Number, required: true, min: 0 }, // selling price, paise, GST inclusive
  mrp: { type: Number, required: true, min: 0 },
  stock: { type: Number, required: true, min: 0, default: 0 },
  lowStockThreshold: { type: Number, default: 5 },
  images: [imageSchema],
  isActive: { type: Boolean, default: true },
});

const productSchema = new Schema(
  {
    seller: { type: ObjectId, ref: "User", required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 200 },
    slug: { type: String, required: true, unique: true },
    description: { type: String, required: true, maxlength: 10000 },
    highlights: [{ type: String, maxlength: 200 }],
    brand: { type: String, trim: true, maxlength: 80, index: true },
    category: { type: ObjectId, ref: "Category", required: true, index: true },
    tags: [{ type: String, lowercase: true, trim: true }],
    images: { type: [imageSchema], default: [] },
    variants: {
      type: [variantSchema],
      validate: [(v) => v.length > 0, "At least one variant is required"],
    },
    specs: [{ key: String, value: String, _id: false }],
    hsnCode: { type: String, maxlength: 10 },
    taxRate: { type: Number, enum: [0, 3, 5, 12, 18, 28], default: 18 },
    weightGrams: { type: Number, min: 0 },
    status: {
      type: String,
      enum: ["draft", "pending_review", "published", "rejected", "archived"],
      default: "draft",
      index: true,
    },
    rejectionReason: String,
    isFeatured: { type: Boolean, default: false },
    rating: {
      avg: { type: Number, default: 0 },
      count: { type: Number, default: 0 },
      dist: { type: [Number], default: [0, 0, 0, 0, 0] }, // index 0 => 1 star
    },
    soldCount: { type: Number, default: 0 },
    viewCount: { type: Number, default: 0 },
    // Denormalised for fast filtering / sorting
    priceMin: { type: Number, default: 0 },
    priceMax: { type: Number, default: 0 },
    mrpMax: { type: Number, default: 0 },
    discountPercent: { type: Number, default: 0 },
    totalStock: { type: Number, default: 0 },
    seo: { title: String, description: String },
    publishedAt: Date,
    aiSummary: { text: String, generatedAt: Date, reviewCount: Number },
  },
  { timestamps: true }
);

productSchema.index({ name: "text", brand: "text", tags: "text", description: "text" }, {
  weights: { name: 10, brand: 6, tags: 5, description: 1 },
  name: "product_text",
});
productSchema.index({ status: 1, category: 1, priceMin: 1 });
productSchema.index({ status: 1, soldCount: -1 });
productSchema.index({ status: 1, publishedAt: -1 });
productSchema.index({ status: 1, "rating.avg": -1 });
productSchema.index({ "variants.sku": 1, seller: 1 });

productSchema.methods.recomputeDerived = function recomputeDerived() {
  const active = this.variants.filter((v) => v.isActive !== false);
  const list = active.length ? active : this.variants;
  this.priceMin = Math.min(...list.map((v) => v.price));
  this.priceMax = Math.max(...list.map((v) => v.price));
  this.mrpMax = Math.max(...list.map((v) => v.mrp));
  const cheapest = list.reduce((a, b) => (b.price < a.price ? b : a), list[0]);
  this.discountPercent = cheapest.mrp > cheapest.price ? Math.round(((cheapest.mrp - cheapest.price) / cheapest.mrp) * 100) : 0;
  this.totalStock = active.reduce((s, v) => s + v.stock, 0);
};

productSchema.pre("validate", function derived() {
  if (this.variants?.length) {
    for (const v of this.variants) if (v.mrp < v.price) v.mrp = v.price;
    this.recomputeDerived();
  }
});

export const Product = mongoose.model("Product", productSchema);

// ---------------------------------------------------------------------------
const reviewSchema = new Schema(
  {
    product: { type: ObjectId, ref: "Product", required: true, index: true },
    user: { type: ObjectId, ref: "User", required: true },
    order: { type: ObjectId, ref: "Order" },
    rating: { type: Number, required: true, min: 1, max: 5 },
    title: { type: String, trim: true, maxlength: 120 },
    comment: { type: String, trim: true, maxlength: 3000 },
    images: [imageSchema],
    verifiedPurchase: { type: Boolean, default: false },
    status: { type: String, enum: ["published", "hidden"], default: "published", index: true },
    helpfulVoters: { type: [ObjectId], select: false, default: [] },
    helpfulCount: { type: Number, default: 0 },
    reports: { type: Number, default: 0 },
    sellerReply: { text: String, at: Date },
  },
  { timestamps: true }
);
reviewSchema.index({ product: 1, user: 1 }, { unique: true });
export const Review = mongoose.model("Review", reviewSchema);

// ---------------------------------------------------------------------------
const questionSchema = new Schema(
  {
    product: { type: ObjectId, ref: "Product", required: true, index: true },
    user: { type: ObjectId, ref: "User", required: true },
    question: { type: String, required: true, trim: true, maxlength: 500 },
    answers: [
      {
        user: { type: ObjectId, ref: "User" },
        text: { type: String, maxlength: 1000 },
        isSeller: Boolean,
        at: { type: Date, default: Date.now },
      },
    ],
    status: { type: String, enum: ["published", "hidden"], default: "published" },
  },
  { timestamps: true }
);
export const Question = mongoose.model("Question", questionSchema);

// ---------------------------------------------------------------------------
const wishlistSchema = new Schema(
  {
    user: { type: ObjectId, ref: "User", required: true },
    product: { type: ObjectId, ref: "Product", required: true },
    priceAtAdd: Number, // for price-drop alerts
  },
  { timestamps: true }
);
wishlistSchema.index({ user: 1, product: 1 }, { unique: true });
export const WishlistItem = mongoose.model("WishlistItem", wishlistSchema);

// ---------------------------------------------------------------------------
const cartSchema = new Schema(
  {
    user: { type: ObjectId, ref: "User", required: true, unique: true },
    items: [
      {
        product: { type: ObjectId, ref: "Product", required: true },
        variant: { type: ObjectId, required: true },
        qty: { type: Number, required: true, min: 1, max: 10 },
        addedAt: { type: Date, default: Date.now },
      },
    ],
    couponCode: String,
    remindedAt: Date,
  },
  { timestamps: true }
);
export const Cart = mongoose.model("Cart", cartSchema);
