import pino from "pino";
import { env } from "./env.js";

export const logger = pino({
  level: env.isTest ? "silent" : env.LOG_LEVEL,
  redact: {
    paths: [
      "req.headers.cookie",
      "req.headers.authorization",
      "req.headers['x-csrf-token']",
      "res.headers['set-cookie']",
      "*.password",
      "*.otp",
    ],
    censor: "[redacted]",
  },
  transport: env.isDev && !process.env.LOG_JSON ? { target: "pino-pretty", options: { colorize: true, translateTime: "SYS:HH:MM:ss" } } : undefined,
});
