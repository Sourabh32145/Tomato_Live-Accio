import { describe, expect, it, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createPool, type Db } from "../src/db/pool.js";

// These tests do not need Postgres or Redis: they cover the HTTP contract shell.
describe("http shell", () => {
  let app: FastifyInstance;
  let db: Db;

  beforeAll(async () => {
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://nobody:nobody@127.0.0.1:1/none",
      REDIS_URL: "redis://127.0.0.1:1",
      JWT_SECRET: "test-secret-at-least-16",
      WEBHOOK_SECRET: "whsec_test",
    });
    db = createPool(config.DATABASE_URL);
    app = await buildApp({ config, db });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await db.end();
  });

  it("GET /health returns ok without touching the database", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("serves OpenAPI docs at /docs", async () => {
    const res = await app.inject({ method: "GET", url: "/docs/json" });
    expect(res.statusCode).toBe(200);
    const spec = res.json() as { openapi: string; paths: Record<string, unknown> };
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.paths["/api/auth/register"]).toBeDefined();
    expect(spec.paths["/api/auth/login"]).toBeDefined();
  });

  it("returns the single error format for unknown routes", async () => {
    const res = await app.inject({ method: "GET", url: "/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(res.json().error).toHaveProperty("message");
    expect(res.json().error).toHaveProperty("details");
  });

  it("returns VALIDATION_ERROR with details for a bad register body", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { role: "admin", email: "not-an-email" },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: { code: string; details: unknown } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.details).not.toBeNull();
  });
});

describe("config", () => {
  it("rejects a missing JWT secret with a readable message", () => {
    expect(() =>
      loadConfig({ DATABASE_URL: "x", REDIS_URL: "y", WEBHOOK_SECRET: "z" }),
    ).toThrow(/JWT_SECRET/);
  });

  it("parses EVAL_MODE as a boolean", () => {
    const config = loadConfig({
      DATABASE_URL: "x",
      REDIS_URL: "y",
      JWT_SECRET: "a-secret-of-sixteen-plus",
      WEBHOOK_SECRET: "z",
      EVAL_MODE: "true",
    });
    expect(config.EVAL_MODE).toBe(true);
  });
});
