import mongoose from "mongoose";
import bcrypt from "bcrypt";

const { Schema } = mongoose;
const ObjectId = Schema.Types.ObjectId;

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

const userSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 254 },
    password: { type: String, select: false },
    phone: { type: String, trim: true, maxlength: 20 },
    fullName: { type: String, trim: true, maxlength: 100 },
    avatar: { url: String, publicId: String },
    gender: { type: String, enum: ["male", "female", "other", "prefer_not_to_say"] },
    dateOfBirth: Date,
    role: { type: String, enum: ["user", "seller", "admin"], default: "user", index: true },
    status: { type: String, enum: ["pending", "active", "banned", "deleted"], default: "pending", index: true },
    emailVerified: { type: Boolean, default: false },
    emailVerifiedAt: Date,
    googleId: { type: String, index: true, sparse: true },
    authProviders: { type: [String], default: ["password"] },
    tokenVersion: { type: Number, default: 0, select: false },
    failedLoginAttempts: { type: Number, default: 0, select: false },
    lockUntil: { type: Date, select: false },
    passwordChangedAt: Date,
    resetPasswordToken: { type: String, select: false },
    resetPasswordExpires: { type: Date, select: false },
    walletBalance: { type: Number, default: 0, min: 0 }, // paise
    marketingOptIn: { type: Boolean, default: false },
    preferredLanguage: { type: String, enum: ["en", "hi"], default: "en" },
    lastLoginAt: Date,
    deletedAt: Date,
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret) => {
        delete ret.password;
        delete ret.tokenVersion;
        delete ret.failedLoginAttempts;
        delete ret.lockUntil;
        delete ret.resetPasswordToken;
        delete ret.resetPasswordExpires;
        delete ret.__v;
        return ret;
      },
    },
  }
);

userSchema.pre("save", async function hashPassword() {
  if (!this.isModified("password") || !this.password) return;
  this.password = await bcrypt.hash(this.password, 12);
  if (!this.isNew) this.passwordChangedAt = new Date();
});

userSchema.methods.comparePassword = function comparePassword(plain) {
  if (!this.password) return false;
  return bcrypt.compare(plain, this.password);
};

userSchema.methods.isLocked = function isLocked() {
  return Boolean(this.lockUntil && this.lockUntil > Date.now());
};

userSchema.methods.registerFailedLogin = async function registerFailedLogin() {
  const attempts = (this.failedLoginAttempts || 0) + 1;
  const update = { $set: { failedLoginAttempts: attempts } };
  if (attempts >= MAX_FAILED_LOGINS) {
    update.$set.lockUntil = new Date(Date.now() + LOCK_MINUTES * 60_000);
    update.$set.failedLoginAttempts = 0;
  }
  await this.constructor.updateOne({ _id: this._id }, update);
};

export const User = mongoose.model("User", userSchema);

// ---------------------------------------------------------------------------
const addressSchema = new Schema(
  {
    user: { type: ObjectId, ref: "User", required: true, index: true },
    fullName: { type: String, required: true, trim: true, maxlength: 100 },
    phone: { type: String, required: true, trim: true, maxlength: 20 },
    line1: { type: String, required: true, trim: true, maxlength: 200 },
    line2: { type: String, trim: true, maxlength: 200 },
    landmark: { type: String, trim: true, maxlength: 100 },
    city: { type: String, required: true, trim: true, maxlength: 80 },
    state: { type: String, required: true, trim: true, maxlength: 80 },
    postalCode: { type: String, required: true, trim: true, maxlength: 12 },
    country: { type: String, default: "India", trim: true },
    type: { type: String, enum: ["home", "work", "other"], default: "home" },
    isDefault: { type: Boolean, default: false },
  },
  { timestamps: true }
);
export const Address = mongoose.model("Address", addressSchema);

// ---------------------------------------------------------------------------
/** Refresh-token sessions. Token is stored hashed; rotation within a family detects token reuse. */
const sessionSchema = new Schema(
  {
    user: { type: ObjectId, ref: "User", required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    family: { type: String, required: true, index: true },
    expiresAt: { type: Date, required: true },
    revokedAt: Date,
    replacedAt: Date,
    ip: String,
    userAgent: String,
    lastUsedAt: Date,
  },
  { timestamps: true }
);
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const Session = mongoose.model("Session", sessionSchema);

// ---------------------------------------------------------------------------
const otpSchema = new Schema({
  email: { type: String, required: true, lowercase: true, index: true },
  purpose: { type: String, enum: ["verify_email", "login"], default: "verify_email" },
  codeHash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
});
otpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const Otp = mongoose.model("Otp", otpSchema);

// ---------------------------------------------------------------------------
const loginHistorySchema = new Schema({
  user: { type: ObjectId, ref: "User", index: true },
  email: String,
  success: Boolean,
  reason: String,
  method: { type: String, default: "password" },
  ip: String,
  userAgent: String,
  at: { type: Date, default: Date.now },
});
loginHistorySchema.index({ at: 1 }, { expireAfterSeconds: 180 * 24 * 3600 });
export const LoginHistory = mongoose.model("LoginHistory", loginHistorySchema);

// ---------------------------------------------------------------------------
const walletTxnSchema = new Schema(
  {
    user: { type: ObjectId, ref: "User", required: true, index: true },
    type: { type: String, enum: ["credit", "debit"], required: true },
    amount: { type: Number, required: true, min: 1 },
    balanceAfter: Number,
    reason: String,
    order: { type: ObjectId, ref: "Order" },
  },
  { timestamps: true }
);
export const WalletTransaction = mongoose.model("WalletTransaction", walletTxnSchema);

// ---------------------------------------------------------------------------
const notificationSchema = new Schema(
  {
    user: { type: ObjectId, ref: "User", required: true, index: true },
    type: { type: String, default: "info" },
    title: { type: String, required: true },
    body: String,
    link: String,
    readAt: Date,
  },
  { timestamps: true }
);
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
export const Notification = mongoose.model("Notification", notificationSchema);
