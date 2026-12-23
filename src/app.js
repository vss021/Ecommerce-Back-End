import express from "express";
import helmet from "helmet";
import cors from "cors";
import compression from "compression";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";
import { pinoHttp } from "pino-http";
import swaggerUi from "swagger-ui-express";
import { randomUUID } from "node:crypto";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { buildOpenApi } from "./lib/router.js";
import { notFound, errorHandler } from "./middlewares/error.js";
import { globalLimiter, stripDollarKeys, csrfProtection } from "./middlewares/security.js";

import auth from "./modules/auth.js";
import catalog from "./modules/catalog.js";
import shop from "./modules/shop.js";
import payments from "./modules/payments.js";
import seller from "./modules/seller.js";
import admin from "./modules/admin.js";
import ai from "./modules/ai.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  if (env.TRUST_PROXY) app.set("trust proxy", env.TRUST_PROXY);

  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const id = req.headers["x-request-id"] || randomUUID();
        res.setHeader("X-Request-Id", id);
        return id;
      },
      autoLogging: { ignore: (req) => req.url.startsWith("/healthz") },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info"),
    })
  );
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          // Swagger UI needs inline styles/scripts on /docs only
          "script-src": ["'self'", "'unsafe-inline'"],
          "img-src": ["'self'", "data:", "https:"],
        },
      },
      crossOriginResourcePolicy: { policy: "cross-origin" },
    })
  );
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || env.corsOrigins.includes(origin)),
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "X-CSRF-Token", "Authorization", "X-Request-Id"],
      maxAge: 600,
    })
  );
  app.use(compression());
  app.use(
    express.json({
      limit: "1mb",
      verify: (req, _res, buf) => {
        if (req.originalUrl.startsWith("/api/v1/payments/webhooks")) req.rawBody = buf.toString("utf8");
      },
    })
  );
  app.use(cookieParser());
  app.use(stripDollarKeys);
  app.use("/api", globalLimiter);
  app.use(csrfProtection);

  // ---- Health ----
  app.get("/healthz", (_req, res) => res.json({ status: "ok", uptime: Math.round(process.uptime()) }));
  app.get("/readyz", async (_req, res) => {
    const up = mongoose.connection.readyState === 1;
    if (up) await mongoose.connection.db.admin().ping();
    res.status(up ? 200 : 503).json({ status: up ? "ready" : "db_unavailable" });
  });

  // ---- API ----
  for (const mod of [auth, catalog, shop, payments, seller, admin, ai]) app.use(mod.prefix, mod.router);

  // ---- Docs ----
  const openapi = buildOpenApi({ title: `${env.APP_NAME} API`, version: "2.0.0", serverUrl: env.apiPublicUrl });
  app.get("/api/v1/openapi.json", (_req, res) => res.json(openapi));
  app.use("/docs", swaggerUi.serve, swaggerUi.setup(openapi, { customSiteTitle: `${env.APP_NAME} API docs` }));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
