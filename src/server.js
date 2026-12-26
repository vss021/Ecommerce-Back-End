import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { connectDB, disconnectDB } from "./config/db.js";
import { createApp } from "./app.js";
import { startJobs, stopJobs } from "./jobs/index.js";

process.on("unhandledRejection", (err) => logger.error({ err }, "Unhandled promise rejection"));
process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "Uncaught exception — shutting down");
  process.exit(1);
});

if (env.SENTRY_DSN) {
  try {
    const Sentry = await import("@sentry/node");
    Sentry.init({ dsn: env.SENTRY_DSN, environment: env.NODE_ENV, tracesSampleRate: 0.1 });
    logger.info("Sentry enabled");
  } catch {
    logger.warn("SENTRY_DSN is set but @sentry/node is not installed (npm i @sentry/node)");
  }
}

await connectDB();
const app = createApp();
const server = app.listen(env.PORT, () => logger.info(`API listening on http://localhost:${env.PORT} (docs: /docs)`));
server.keepAliveTimeout = 65_000;
if (!env.JOBS_DISABLED) startJobs();

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Graceful shutdown started");
  stopJobs();
  server.close(async () => {
    await disconnectDB();
    logger.info("Shutdown complete");
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 15_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
