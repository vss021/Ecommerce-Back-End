import mongoose from "mongoose";

const { Schema } = mongoose;
const ObjectId = Schema.Types.ObjectId;

export const ITEM_STATUSES = [
  "pending", // awaiting payment
  "confirmed",
  "packed",
  "shipped",
  "out_for_delivery",
  "delivered",
  "cancelled",
  "return_requested",
  "returned",
  "refunded",
];
export const ORDER_STATUSES = [
  "pending_payment",
  "confirmed",
  "processing",
  "shipped",
  "delivered",
  "cancelled",
  "payment_failed",
  "completed",
];

const historySchema = new Schema(
  { status: String, at: { type: Date, default: Date.now }, by: { type: ObjectId, ref: "User" }, note: String },
  { _id: false }
);

const orderItemSchema = new Schema({
  product: { type: ObjectId, ref: "Product", required: true },
  variant: { type: ObjectId, required: true },
  seller: { type: ObjectId, ref: "User", required: true, index: true },
  name: { type: String, required: true },
  slug: String,
  sku: String,
  image: String,
  attributes: { type: Map, of: String },
  qty: { type: Number, required: true, min: 1 },
  unitPrice: { type: Number, required: true }, // paise, GST inclusive
  mrp: Number,
  lineTotal: { type: Number, required: true },
  discount: { type: Number, default: 0 }, // coupon share allocated to this line
  taxRate: { type: Number, default: 0 },
  taxAmount: { type: Number, default: 0 },
  hsnCode: String,
  commissionRate: { type: Number, default: 10 },
  returnable: { type: Boolean, default: true },
  returnWindowDays: { type: Number, default: 7 },
  status: { type: String, enum: ITEM_STATUSES, default: "pending" },
  history: [historySchema],
  tracking: { carrier: String, trackingNumber: String, url: String },
  shippedAt: Date,
  deliveredAt: Date,
  cancelledAt: Date,
  cancelReason: String,
  refundedAmount: { type: Number, default: 0 },
});

const orderSchema = new Schema(
  {
    orderNumber: { type: String, required: true, unique: true },
    user: { type: ObjectId, ref: "User", required: true, index: true },
    items: { type: [orderItemSchema], validate: [(v) => v.length > 0, "Order needs items"] },
    shippingAddress: {
      fullName: String,
      phone: String,
      line1: String,
      line2: String,
      landmark: String,
      city: String,
      state: String,
      postalCode: String,
      country: String,
    },
    pricing: {
      subtotal: { type: Number, required: true },
      mrpTotal: Number,
      discount: { type: Number, default: 0 },
      shipping: { type: Number, default: 0 },
      codFee: { type: Number, default: 0 },
      tax: { type: Number, default: 0 },
      total: { type: Number, required: true },
    },
    coupon: { code: String, discount: Number },
    payment: {
      method: { type: String, enum: ["cod", "online", "wallet"], required: true },
      provider: String, // razorpay | mock | cod | wallet
      status: {
        type: String,
        enum: ["pending", "paid", "failed", "refunded", "partially_refunded", "cod_pending"],
        default: "pending",
      },
      providerOrderId: { type: String, index: true, sparse: true },
      providerPaymentId: String,
      paidAt: Date,
      walletUsed: { type: Number, default: 0 },
      refunds: [
        {
          amount: Number,
          providerRefundId: String,
          to: { type: String, enum: ["source", "wallet"] },
          reason: String,
          itemId: ObjectId,
          at: { type: Date, default: Date.now },
        },
      ],
    },
    status: { type: String, enum: ORDER_STATUSES, default: "pending_payment", index: true },
    history: [historySchema],
    expiresAt: Date, // pending_payment orders auto-cancel after this
    invoiceNumber: String,
    notes: { type: String, maxlength: 500 },
    gift: { wrap: Boolean, message: { type: String, maxlength: 300 } },
    ip: String,
  },
  { timestamps: true }
);
orderSchema.index({ user: 1, createdAt: -1 });
orderSchema.index({ "items.seller": 1, createdAt: -1 });
orderSchema.index({ status: 1, expiresAt: 1 });
orderSchema.index({ createdAt: -1 });
export const Order = mongoose.model("Order", orderSchema);

// ---------------------------------------------------------------------------
const couponSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true, maxlength: 30 },
    description: String,
    type: { type: String, enum: ["percent", "flat"], required: true },
    value: { type: Number, required: true, min: 1 }, // percent (1-100) or paise
    maxDiscount: Number, // paise cap for percent coupons
    minOrderValue: { type: Number, default: 0 },
    startsAt: Date,
    expiresAt: Date,
    usageLimit: Number,
    usedCount: { type: Number, default: 0 },
    perUserLimit: { type: Number, default: 1 },
    firstOrderOnly: { type: Boolean, default: false },
    categories: [{ type: ObjectId, ref: "Category" }],
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);
export const Coupon = mongoose.model("Coupon", couponSchema);

// ---------------------------------------------------------------------------
const returnSchema = new Schema(
  {
    order: { type: ObjectId, ref: "Order", required: true, index: true },
    item: { type: ObjectId, required: true },
    user: { type: ObjectId, ref: "User", required: true, index: true },
    seller: { type: ObjectId, ref: "User", required: true, index: true },
    reason: {
      type: String,
      enum: ["damaged", "defective", "wrong_item", "not_as_described", "size_issue", "changed_mind", "other"],
      required: true,
    },
    comment: { type: String, maxlength: 1000 },
    images: [{ url: String, publicId: String, _id: false }],
    status: {
      type: String,
      enum: ["requested", "approved", "rejected", "picked_up", "refunded"],
      default: "requested",
      index: true,
    },
    refundAmount: Number,
    refundTo: { type: String, enum: ["source", "wallet"], default: "source" },
    history: [historySchema],
  },
  { timestamps: true }
);
export const ReturnRequest = mongoose.model("ReturnRequest", returnSchema);

// ---------------------------------------------------------------------------
const sellerProfileSchema = new Schema(
  {
    user: { type: ObjectId, ref: "User", required: true, unique: true },
    storeName: { type: String, required: true, trim: true, maxlength: 80 },
    slug: { type: String, required: true, unique: true },
    description: { type: String, maxlength: 2000 },
    logo: String,
    banner: String,
    supportEmail: String,
    supportPhone: String,
    gstin: { type: String, uppercase: true, trim: true },
    pan: { type: String, uppercase: true, trim: true, select: false },
    bank: {
      accountHolder: String,
      accountNumberEnc: { type: String, select: false }, // AES-256-GCM
      accountLast4: String,
      ifsc: { type: String, uppercase: true },
      bankName: String,
    },
    pickupAddress: { line1: String, line2: String, city: String, state: String, postalCode: String },
    kycStatus: { type: String, enum: ["pending", "approved", "rejected", "suspended"], default: "pending", index: true },
    kycNotes: String,
    commissionRate: { type: Number, min: 0, max: 100 },
    autoApproveProducts: { type: Boolean, default: false },
    rating: { avg: { type: Number, default: 0 }, count: { type: Number, default: 0 } },
    approvedAt: Date,
  },
  { timestamps: true }
);
export const SellerProfile = mongoose.model("SellerProfile", sellerProfileSchema);

// ---------------------------------------------------------------------------
/** Seller money ledger. Positive = owed to the seller, negative = owed by the seller. */
const ledgerSchema = new Schema(
  {
    seller: { type: ObjectId, ref: "User", required: true, index: true },
    order: { type: ObjectId, ref: "Order" },
    item: ObjectId,
    type: { type: String, enum: ["sale", "commission", "refund", "payout", "adjustment"], required: true },
    amount: { type: Number, required: true },
    status: { type: String, enum: ["pending", "available", "paid"], default: "pending", index: true },
    availableAt: Date,
    payout: { type: ObjectId, ref: "Payout" },
    note: String,
  },
  { timestamps: true }
);
ledgerSchema.index({ seller: 1, item: 1, type: 1 }, { unique: true, partialFilterExpression: { type: { $in: ["sale", "commission"] } } });
export const LedgerEntry = mongoose.model("LedgerEntry", ledgerSchema);

const payoutSchema = new Schema(
  {
    seller: { type: ObjectId, ref: "User", required: true, index: true },
    amount: { type: Number, required: true },
    status: { type: String, enum: ["processing", "paid", "failed"], default: "processing" },
    reference: String,
    entryCount: Number,
    createdBy: { type: ObjectId, ref: "User" },
    paidAt: Date,
    note: String,
  },
  { timestamps: true }
);
export const Payout = mongoose.model("Payout", payoutSchema);
