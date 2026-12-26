import dotenv from "dotenv";
import { z } from "zod";

dotenv.config({ quiet: true });

const bool = (def) =>
  z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((v) => (v === undefined ? def : v === "true" || v === "1"));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  // MOGO_URL kept as a fallback for the legacy .env name
  MONGO_URI: z.string().min(1).optional(),
  MOGO_URL: z.string().optional(),

  APP_NAME: z.string().default("ShopSphere"),
  FRONTEND_URL: z.string().url().default("http://localhost:5173"),
  API_PUBLIC_URL: z.string().url().optional(),
  CORS_ORIGINS: z.string().optional(), // comma separated, defaults to FRONTEND_URL
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),

  JWT_ACCESS_SECRET: z.string().min(32).optional(),
  JWT_SECRET_KEY: z.string().optional(), // legacy name
  ACCESS_TOKEN_TTL_MIN: z.coerce.number().int().positive().default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  COOKIE_SAMESITE: z.enum(["lax", "strict", "none"]).default("lax"),
  COOKIE_SECURE: bool(undefined),
  COOKIE_DOMAIN: z.string().optional(),
  ENCRYPTION_KEY: z.string().optional(), // 64 hex chars (32 bytes) for AES-256-GCM

  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().optional(),
  SMTP_SECURE: bool(true),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_MAIL: z.string().optional(), // legacy
  SMTP_PASSWORD: z.string().optional(), // legacy
  MAIL_FROM: z.string().optional(),

  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  UPLOAD_FOLDER: z.string().default("shopsphere"),

  PAYMENT_PROVIDER: z.enum(["razorpay", "mock"]).default("mock"),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  CURRENCY: z.string().default("INR"),

  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),

  ANTHROPIC_API_KEY: z.string().optional(),
  AI_MODEL: z.string().default("claude-opus-5-5"),

  SENTRY_DSN: z.string().optional(),
  LOG_LEVEL: z.string().default("info"),

  // Commerce rules (amounts in paise)
  FREE_SHIPPING_THRESHOLD: z.coerce.number().int().default(49900),
  SHIPPING_FEE: z.coerce.number().int().default(4900),
  COD_FEE: z.coerce.number().int().default(2900),
  COD_MAX_ORDER: z.coerce.number().int().default(1000000),
  DEFAULT_COMMISSION_RATE: z.coerce.number().min(0).max(100).default(10),
  PAYMENT_WINDOW_MIN: z.coerce.number().int().default(30),
  MAX_ORDERS_PER_HOUR: z.coerce.number().int().default(5),
  PLATFORM_STATE: z.string().default("Rajasthan"),
  PLATFORM_GSTIN: z.string().default("08AAAAA0000A1Z5"),

  RATE_LIMIT_DISABLED: bool(false),
  JOBS_DISABLED: bool(false),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment configuration:\n", z.prettifyError(parsed.error));
  process.exit(1);
}

const e = parsed.data;
const isProd = e.NODE_ENV === "production";
const isTest = e.NODE_ENV === "test";

const accessSecret = e.JWT_ACCESS_SECRET || e.JWT_SECRET_KEY;
if (!accessSecret && !isTest) {
  console.error("JWT_ACCESS_SECRET (min 32 chars) is required");
  process.exit(1);
}
if (isProd && (accessSecret?.length ?? 0) < 32) {
  console.error("JWT_ACCESS_SECRET must be at least 32 characters in production");
  process.exit(1);
}

export const env = {
  ...e,
  isProd,
  isTest,
  isDev: e.NODE_ENV === "development",
  mongoUri: e.MONGO_URI || e.MOGO_URL || "mongodb://127.0.0.1:27017/shopsphere",
  accessSecret: accessSecret || "test-secret-test-secret-test-secret-123",
  corsOrigins: (e.CORS_ORIGINS || e.FRONTEND_URL).split(",").map((s) => s.trim()).filter(Boolean),
  cookieSecure: e.COOKIE_SECURE ?? isProd,
  smtpUser: e.SMTP_USER || e.SMTP_MAIL,
  smtpPass: e.SMTP_PASS || e.SMTP_PASSWORD,
  mailFrom: e.MAIL_FROM || `${e.APP_NAME} <${e.SMTP_USER || e.SMTP_MAIL || "no-reply@example.com"}>`,
  cloudinaryEnabled: Boolean(e.CLOUDINARY_CLOUD_NAME && e.CLOUDINARY_API_KEY && e.CLOUDINARY_API_SECRET),
  googleEnabled: Boolean(e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET),
  aiEnabled: Boolean(e.ANTHROPIC_API_KEY),
  apiPublicUrl: e.API_PUBLIC_URL || `http://localhost:${e.PORT}`,
};

if (env.PAYMENT_PROVIDER === "mock" && isProd) {
  console.error("PAYMENT_PROVIDER=mock is not allowed in production");
  process.exit(1);
}
if (env.PAYMENT_PROVIDER === "razorpay" && !(e.RAZORPAY_KEY_ID && e.RAZORPAY_KEY_SECRET)) {
  console.error("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required when PAYMENT_PROVIDER=razorpay");
  process.exit(1);
}
