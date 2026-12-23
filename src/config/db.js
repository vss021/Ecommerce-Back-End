import mongoose from "mongoose";
import { env } from "./env.js";
import { logger } from "./logger.js";

mongoose.set("strictQuery", true);
// NoSQL-injection protection is done by Zod validation (every input is type-checked before it
// reaches a query) plus the `stripDollarKeys` middleware. Mongoose's global `sanitizeFilter`
// is not used because it would also neutralise the app's own `$gte`/`$in` operators.

let supportsTransactions = false;

export async function connectDB(uri = env.mongoUri) {
  const conn = await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000, autoIndex: !env.isProd });
  try {
    const hello = await conn.connection.db.admin().command({ hello: 1 });
    supportsTransactions = Boolean(hello.setName || hello.msg === "isdbgrid");
  } catch {
    supportsTransactions = false;
  }
  logger.info({ db: conn.connection.name, transactions: supportsTransactions }, "MongoDB connected");
  if (!supportsTransactions) {
    logger.warn("MongoDB is not a replica set: multi-document transactions disabled (using compensating writes)");
  }
  return conn;
}

export const dbSupportsTransactions = () => supportsTransactions;

export async function disconnectDB() {
  await mongoose.disconnect();
}
