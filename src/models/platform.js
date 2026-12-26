import mongoose from "mongoose";

const { Schema } = mongoose;
const ObjectId = Schema.Types.ObjectId;

const bannerSchema = new Schema(
  {
    title: { type: String, required: true, maxlength: 120 },
    subtitle: { type: String, maxlength: 240 },
    image: { type: String, required: true },
    link: String,
    cta: String,
    placement: { type: String, enum: ["hero", "offer", "sidebar"], default: "hero", index: true },
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
    startsAt: Date,
    endsAt: Date,
  },
  { timestamps: true }
);
export const Banner = mongoose.model("Banner", bannerSchema);

const auditSchema = new Schema({
  actor: { type: ObjectId, ref: "User" },
  actorRole: String,
  action: { type: String, required: true, index: true },
  entityType: String,
  entityId: String,
  changes: Schema.Types.Mixed,
  ip: String,
  at: { type: Date, default: Date.now, index: true },
});
export const AuditLog = mongoose.model("AuditLog", auditSchema);

const subscriberSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    status: { type: String, enum: ["subscribed", "unsubscribed"], default: "subscribed" },
    source: String,
  },
  { timestamps: true }
);
export const Subscriber = mongoose.model("Subscriber", subscriberSchema);

const ticketSchema = new Schema(
  {
    user: { type: ObjectId, ref: "User" },
    name: String,
    email: { type: String, required: true, lowercase: true },
    subject: { type: String, required: true, maxlength: 200 },
    message: { type: String, required: true, maxlength: 5000 },
    order: { type: ObjectId, ref: "Order" },
    status: { type: String, enum: ["open", "pending", "resolved", "closed"], default: "open", index: true },
    replies: [{ by: { type: ObjectId, ref: "User" }, staff: Boolean, text: String, at: { type: Date, default: Date.now } }],
  },
  { timestamps: true }
);
export const SupportTicket = mongoose.model("SupportTicket", ticketSchema);

/** Atomic counters (invoice numbers). */
const counterSchema = new Schema({ _id: String, seq: { type: Number, default: 0 } });
export const Counter = mongoose.model("Counter", counterSchema);
export async function nextSeq(name, session) {
  const c = await Counter.findOneAndUpdate({ _id: name }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after", session });
  return c.seq;
}

/** Processed payment-webhook ids for idempotency. */
const webhookEventSchema = new Schema({
  provider: String,
  eventId: { type: String, required: true, unique: true },
  type: String,
  receivedAt: { type: Date, default: Date.now },
});
webhookEventSchema.index({ receivedAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });
export const WebhookEvent = mongoose.model("WebhookEvent", webhookEventSchema);
