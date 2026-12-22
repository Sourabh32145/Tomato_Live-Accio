import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db/pool.js";

// /health does not touch the database, so this needs no Postgres or Redis.
describe("rate limiting", () => {
  it("answers 429 in the standard error format once a caller is over the limit", async () => {
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
      REDIS_URL: "redis://127.0.0.1:1",
      JWT_SECRET: "rate-limit-test-secret",
      WEBHOOK_SECRET: "whsec_rate_limit_test",
      RATE_LIMIT_PER_MINUTE: "3",
    });
    const db = createPool(config.DATABASE_URL);
    const app = await buildApp({ config, db });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        const res = await app.inject({ method: "GET", url: "/health", headers: { authorization: "Bearer caller-a" } });
        statuses.push(res.statusCode);
      }
      expect(statuses).toEqual([200, 200, 200, 429]);

      const limited = await app.inject({ method: "GET", url: "/health", headers: { authorization: "Bearer caller-a" } });
      expect(limited.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });

      // Another caller has their own bucket.
      const other = await app.inject({ method: "GET", url: "/health", headers: { authorization: "Bearer caller-b" } });
      expect(other.statusCode).toBe(200);
    } finally {
      await app.close();
      await db.end();
    }
  });
});
