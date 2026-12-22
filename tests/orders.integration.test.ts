import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createPool, type Db } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { computeSignature } from "../src/modules/payments/signature.js";

// Integration tests need a database that is safe to wipe. Only TEST_DATABASE_URL is used.
const TEST_DB = process.env.TEST_DATABASE_URL;
const WEBHOOK_SECRET = "whsec_integration_test";
const describeDb = TEST_DB ? describe : describe.skip;

if (TEST_DB && (TEST_DB.includes("neon.tech") || process.env.NODE_ENV === "production")) {
  throw new Error("Refusing to run integration tests against a hosted or production database");
}

interface Actor {
  id: string;
  token: string;
}

describeDb("orders, state machine and payments (integration)", () => {
  let app: FastifyInstance;
  let db: Db;
  let adminToken: string;

  beforeAll(async () => {
    await migrate(TEST_DB!);
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_DB!,
      REDIS_URL: "redis://127.0.0.1:1",
      JWT_SECRET: "integration-test-secret-value",
      WEBHOOK_SECRET,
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
    const admin = await db.query<{ id: string }>(
      "INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', 'admin@test.invalid', 'x') RETURNING id",
    );
    adminToken = app.jwt.sign({ sub: admin.rows[0]!.id, role: "admin" });
  });

  async function evalActors(customers: number) {
    const res = await app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: {
        riders: 1,
        restaurants: 1,
        customers,
        near: { lat: 12.97, lng: 77.59 },
        rider_capacity: 2,
      },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      riders: { id: string; token: string; capacity: number }[];
      restaurants: { id: string; token: string }[];
      customers: Actor[];
    };
  }

  async function setup() {
    const actors = await evalActors(2);
    return {
      restaurant: actors.restaurants[0]!,
      customer: actors.customers[0]!,
      otherCustomer: actors.customers[1]!,
    };
  }

  const orderBody = (restaurantId: string, total = 250) => ({
    restaurant_id: restaurantId,
    total,
    drop_lat: 12.98,
    drop_lng: 77.6,
  });

  function placeOrder(token: string, key: string, body: unknown) {
    return app.inject({
      method: "POST",
      url: "/api/orders",
      headers: { authorization: `Bearer ${token}`, "idempotency-key": key },
      payload: body as object,
    });
  }

  function setStatus(token: string, orderId: string, status: string) {
    return app.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status },
    });
  }

  function webhook(event: unknown, t = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET) {
    const raw = JSON.stringify(event);
    const signature = computeSignature(secret, t, raw);
    return app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: { "content-type": "application/json", "x-signature": `t=${t},v1=${signature}` },
      payload: raw,
    });
  }

  const paid = (orderId: string, amount = 250) => ({
    id: `evt_${randomUUID()}`,
    type: "payment.succeeded",
    data: { order_id: orderId, amount },
  });

  async function placeAndPay(s: { restaurant: Actor; customer: Actor }, key = randomUUID()) {
    const res = await placeOrder(s.customer.token, key, orderBody(s.restaurant.id));
    expect(res.statusCode).toBe(201);
    const order = res.json();
    const paidRes = await webhook(paid(order.id));
    expect(paidRes.statusCode).toBe(200);
    return order as { id: string; status: string };
  }

  it("requires an Idempotency-Key header", async () => {
    const s = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/api/orders",
      headers: { authorization: `Bearer ${s.customer.token}` },
      payload: orderBody(s.restaurant.id),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("returns the original order for a replayed key, and rejects key reuse with a different body", async () => {
    const s = await setup();
    const first = await placeOrder(s.customer.token, "key-1", orderBody(s.restaurant.id));
    expect(first.statusCode).toBe(201);

    const replay = await placeOrder(s.customer.token, "key-1", orderBody(s.restaurant.id));
    expect(replay.statusCode).toBe(200);
    expect(replay.json().id).toBe(first.json().id);

    const clash = await placeOrder(s.customer.token, "key-1", orderBody(s.restaurant.id, 999));
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("creates exactly one order under 20 parallel requests with the same key", async () => {
    const s = await setup();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => placeOrder(s.customer.token, "race-1", orderBody(s.restaurant.id))),
    );
    expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
    const count = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
    expect(count.rows[0]!.n).toBe(1);
  });

  it("keeps an order unpaid until a signed payment arrives", async () => {
    const s = await setup();
    const order = (await placeOrder(s.customer.token, "k-pay", orderBody(s.restaurant.id))).json();

    const early = await setStatus(s.restaurant.token, order.id, "ACCEPTED");
    expect(early.statusCode).toBe(409);
    expect(early.json().error.code).toBe("PAYMENT_REQUIRED");

    expect((await webhook(paid(order.id))).statusCode).toBe(200);
    const accepted = await setStatus(s.restaurant.token, order.id, "ACCEPTED");
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().status).toBe("ACCEPTED");
  });

  it("rejects forged and stale webhooks without changing the order", async () => {
    const s = await setup();
    const order = (await placeOrder(s.customer.token, "k-forge", orderBody(s.restaurant.id))).json();

    const forged = await webhook(paid(order.id), undefined, "attacker-secret");
    expect(forged.statusCode).toBe(401);
    expect(forged.json().error.code).toBe("INVALID_SIGNATURE");

    const stale = await webhook(paid(order.id), Math.floor(Date.now() / 1000) - 3600);
    expect(stale.statusCode).toBe(400);
    expect(stale.json().error.code).toBe("STALE_TIMESTAMP");

    const check = await app.inject({
      method: "GET",
      url: `/api/orders/${order.id}`,
      headers: { authorization: `Bearer ${s.customer.token}` },
    });
    expect(check.json().payment_status).toBe("PENDING");
  });

  it("processes a payment event once even when it is replayed", async () => {
    const s = await setup();
    const order = (await placeOrder(s.customer.token, "k-replay", orderBody(s.restaurant.id))).json();
    const event = paid(order.id);

    expect((await webhook(event)).json()).toEqual({ received: true, duplicate: false });
    expect((await webhook(event)).json()).toEqual({ received: true, duplicate: true });

    const n = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND type = 'PAYMENT_SUCCEEDED'",
      [order.id],
    );
    expect(n.rows[0]!.n).toBe(1);
  });

  it("rejects underpayment and leaves the event unclaimed so it can be retried", async () => {
    const s = await setup();
    const order = (await placeOrder(s.customer.token, "k-short", orderBody(s.restaurant.id))).json();
    const event = paid(order.id, 100);

    const short = await webhook(event);
    expect(short.statusCode).toBe(400);
    expect(short.json().error.code).toBe("AMOUNT_MISMATCH");

    const claimed = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM payment_events WHERE id = $1", [
      event.id,
    ]);
    expect(claimed.rows[0]!.n).toBe(0);
  });

  it("enforces legal transitions and roles", async () => {
    const s = await setup();
    const order = await placeAndPay(s);

    const skip = await setStatus(s.restaurant.token, order.id, "DELIVERED");
    expect(skip.statusCode).toBe(409);
    expect(skip.json().error.code).toBe("ILLEGAL_TRANSITION");

    const wrongRole = await setStatus(s.customer.token, order.id, "ACCEPTED");
    expect(wrongRole.statusCode).toBe(403);
    expect(wrongRole.json().error.code).toBe("FORBIDDEN");

    expect((await setStatus(s.restaurant.token, order.id, "ACCEPTED")).statusCode).toBe(200);
    expect((await setStatus(s.restaurant.token, order.id, "READY")).statusCode).toBe(200);

    const repeat = await setStatus(s.restaurant.token, order.id, "READY");
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().status).toBe("READY");

    const cancelAfterReady = await setStatus(s.customer.token, order.id, "CANCELLED");
    expect(cancelAfterReady.statusCode).toBe(403);
  });

  it("lets the customer cancel before the restaurant accepts, and blocks cancels after pickup", async () => {
    const s = await setup();
    const order = await placeAndPay(s);
    expect((await setStatus(s.customer.token, order.id, "CANCELLED")).statusCode).toBe(200);

    // Repeating CANCELLED is a no-op (200); moving a cancelled order anywhere else is illegal.
    const repeat = await setStatus(s.restaurant.token, order.id, "CANCELLED");
    expect(repeat.statusCode).toBe(200);
    const revive = await setStatus(s.restaurant.token, order.id, "ACCEPTED");
    expect(revive.statusCode).toBe(409);
    expect(revive.json().error.code).toBe("ILLEGAL_TRANSITION");

    const second = await placeAndPay(s);
    await setStatus(s.restaurant.token, second.id, "ACCEPTED");
    await setStatus(s.restaurant.token, second.id, "READY");
    expect((await setStatus(adminToken, second.id, "PICKED_UP")).statusCode).toBe(200);
    const late = await setStatus(adminToken, second.id, "CANCELLED");
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe("ILLEGAL_TRANSITION");
  });

  it("hides another customer's order behind a 404", async () => {
    const s = await setup();
    const order = (await placeOrder(s.customer.token, "k-private", orderBody(s.restaurant.id))).json();
    const res = await app.inject({
      method: "GET",
      url: `/api/orders/${order.id}`,
      headers: { authorization: `Bearer ${s.otherCustomer.token}` },
    });
    expect(res.statusCode).toBe(404);
  });

  it("returns the order with its timeline to its own customer", async () => {
    const s = await setup();
    const order = await placeAndPay(s);
    const res = await app.inject({
      method: "GET",
      url: `/api/orders/${order.id}`,
      headers: { authorization: `Bearer ${s.customer.token}` },
    });
    expect(res.statusCode).toBe(200);
    const types = res.json().events.map((e: { type: string }) => e.type);
    expect(types).toEqual(["ORDER_PLACED", "PAYMENT_SUCCEEDED"]);
  });
});
