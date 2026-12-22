import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type OpenAI from "openai";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createPool, type Db } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { askSupport } from "../src/modules/support/ask.js";

// Needs a throwaway Postgres. The model is replaced by a scripted fake, so no network call is made.
const TEST_DB = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DB ? describe : describe.skip;

if (TEST_DB && (TEST_DB.includes("neon.tech") || process.env.NODE_ENV === "production")) {
  throw new Error("Refusing to run support tests against a hosted or production database");
}

type Msg = { role: string; content?: string | null; tool_calls?: unknown[] };

// A fake OpenAI client. `reply` gets the call number and the messages so far, and returns the assistant message.
function fakeLlm(reply: (call: number, messages: Msg[]) => Msg | Promise<Msg>) {
  let calls = 0;
  const llm = {
    chat: {
      completions: {
        create: async (req: { messages: Msg[] }) => {
          const message = await reply(calls++, req.messages);
          return { choices: [{ message }] };
        },
      },
    },
  };
  return { llm: llm as unknown as OpenAI, calls: () => calls };
}

describeDb("AI support (integration)", () => {
  let app: FastifyInstance;
  let db: Db;
  let config: ReturnType<typeof loadConfig>;

  beforeAll(async () => {
    await migrate(TEST_DB!);
    config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_DB!,
      REDIS_URL: "redis://127.0.0.1:1",
      JWT_SECRET: "support-test-secret-value",
      WEBHOOK_SECRET: "whsec_support_test",
      EVAL_MODE: "true",
    });
    db = createPool(TEST_DB!);
    app = await buildApp({ config, db });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await db.end();
  });

  beforeEach(async () => {
    await db.query(
      "TRUNCATE payment_events, idempotency_keys, order_events, offers, orders, riders, restaurants, users RESTART IDENTITY CASCADE",
    );
  });

  async function actors() {
    const res = await app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: { riders: 1, restaurants: 1, customers: 2, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 },
    });
    return res.json() as {
      restaurants: { id: string; token: string }[];
      customers: { id: string; token: string }[];
    };
  }

  // A READY, paid order for customer 0.
  async function readyOrder(a: Awaited<ReturnType<typeof actors>>) {
    const r = await db.query<{ id: string }>(
      `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, items, drop_lat, drop_lng)
       VALUES ($1, $2, 'READY', 'PAID', 100, '[]', 12.98, 77.6) RETURNING id`,
      [a.customers[0]!.id, a.restaurants[0]!.id],
    );
    return r.rows[0]!.id;
  }

  it("answers without a model using facts only, and reports the source", async () => {
    const a = await actors();
    const orderId = await readyOrder(a);
    const customer = { userId: a.customers[0]!.id, role: "customer" as const };

    const out = await askSupport({ db, config, ctx: null, llm: null }, customer, {
      question: "where is my order?",
      orderId,
    });
    expect(out.source).toBe("template");
    expect(out.status).toBe("READY");
    expect(out.answer).toContain("ready");
    expect(out.tools_used).toEqual([]);
  });

  it("uses a model answer when it calls tools and names the real status", async () => {
    const a = await actors();
    const orderId = await readyOrder(a);
    const customer = { userId: a.customers[0]!.id, role: "customer" as const };

    const { llm, calls } = fakeLlm((call) =>
      call === 0
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "c1",
                type: "function",
                function: { name: "get_order_status", arguments: JSON.stringify({ order_id: orderId }) },
              },
            ],
          }
        : { role: "assistant", content: "Your order is READY and waiting for a rider." },
    );

    const out = await askSupport({ db, config, ctx: null, llm }, customer, { question: "status?", orderId });
    expect(out.source).toBe("llm");
    expect(out.answer).toContain("READY");
    expect(out.tools_used).toEqual(["get_order_status"]);
    expect(calls()).toBe(2);
  });

  it("discards a model answer that names the wrong status and uses the template", async () => {
    const a = await actors();
    const orderId = await readyOrder(a);
    const customer = { userId: a.customers[0]!.id, role: "customer" as const };

    const { llm } = fakeLlm(() => ({ role: "assistant", content: "Good news, it was DELIVERED already." }));
    const out = await askSupport({ db, config, ctx: null, llm }, customer, { question: "status?", orderId });
    expect(out.source).toBe("template");
    expect(out.answer).not.toContain("DELIVERED");
    expect(out.status).toBe("READY");
  });

  it("falls back to the template when the model fails", async () => {
    const a = await actors();
    const orderId = await readyOrder(a);
    const customer = { userId: a.customers[0]!.id, role: "customer" as const };

    const { llm } = fakeLlm(() => {
      throw new Error("network down");
    });
    const out = await askSupport({ db, config, ctx: null, llm }, customer, { question: "status?", orderId });
    expect(out.source).toBe("template");
    expect(out.status).toBe("READY");
  });

  it("never calls the model for an order the caller cannot see", async () => {
    const a = await actors();
    const orderId = await readyOrder(a);
    const stranger = { userId: a.customers[1]!.id, role: "customer" as const };

    const { llm, calls } = fakeLlm(() => ({ role: "assistant", content: "x" }));
    await expect(
      askSupport({ db, config, ctx: null, llm }, stranger, { question: "status?", orderId }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(calls()).toBe(0);
  });

  it("serves the ask route with the real tool names and response fields", async () => {
    const a = await actors();
    const orderId = await readyOrder(a);
    const res = await app.inject({
      method: "POST",
      url: "/api/support/ask",
      headers: { authorization: `Bearer ${a.customers[0]!.token}` },
      payload: { question: "where is my order?", order_id: orderId },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ order_id: orderId, status: "READY", source: "template", tools_used: [] });
    // Without a key on this server, the template is used, so the route still answers.
  });

  it("classifies open orders for admins and refuses everyone else", async () => {
    const a = await actors();
    await readyOrder(a);
    const admin = app.jwt.sign({ sub: a.customers[0]!.id, role: "admin" });
    const ok = await app.inject({ method: "GET", url: "/api/admin/delays", headers: { authorization: `Bearer ${admin}` } });
    expect(ok.statusCode).toBe(200);
    const delays = (ok.json() as { delays: { status: string; category: string }[] }).delays;
    expect(delays).toHaveLength(1);
    expect(delays[0]!.category).toBe("ON_TIME");

    const denied = await app.inject({
      method: "GET",
      url: "/api/admin/delays",
      headers: { authorization: `Bearer ${a.customers[0]!.token}` },
    });
    expect(denied.statusCode).toBe(403);
  });
});
