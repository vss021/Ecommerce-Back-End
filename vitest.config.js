import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./tests/globalSetup.js"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
    env: {
      NODE_ENV: "test",
      JWT_ACCESS_SECRET: "test-secret-test-secret-test-secret-123456",
      PAYMENT_PROVIDER: "mock",
      RATE_LIMIT_DISABLED: "true",
      JOBS_DISABLED: "true",
      FRONTEND_URL: "http://localhost:5173",
    },
  },
});
