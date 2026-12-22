import type { AddressInfo } from "node:net";
import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createPool, type Db } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { DISPATCH_QUEUE, type DispatchContext, type DispatchJob } from "../src/modules/dispatch/context.js";
import { dispatchOrder } from "../src/modules/dispatch/matcher.js";
import { surgeSnapshot, resetSurgeCache, SURGE_MULTIPLIER } from "../src/modules/dispatch/surge.js";
import { pingRider } from "../src/modules/riders/locationStore.js";

// Needs a throwaway Postgres and Redis. Never point these at hosted services.
const TEST_DB = process.env.TEST_DATABASE_URL;
const TEST_REDIS = process.env.TEST_REDIS_URL;
const describeDb = TEST_DB && TEST_REDIS ? describe : describe.skip;

if (TEST_DB && (TEST_DB.includes("neon.tech") || process.env.NODE_ENV === "production")) {
  throw new Error("Refusing to run bonus tests against a hosted or production database");
}

const R = { lat: 12.97, lng: 77.59 }; // restaurant

describeDb("batching and surge (integration)", () => {
  let app: FastifyInstance;
  let db: Db;
  let redis: Redis;
  let queue: Queue<DispatchJob>;
  let ctx: DispatchContext;
  let base: string;

  beforeAll(async () => {
    await migrate(TEST_DB!);
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_DB!,
      REDIS_URL: TEST_REDIS!,
      JWT_SECRET: "bonus-test-secret-value",
      WEBHOOK_SECRET: "whsec_bonus_test",
      EVAL_MODE: "true",
    });
    db = createPool(TEST_DB!);
    redis = new Redis(TEST_REDIS!, { maxRetriesPerRequest: 3 });
    queue = new Queue<DispatchJob>(DISPATCH_QUEUE, { connection: redis });
    ctx = { db, redis, queue, config };
    app = await buildApp({ config, db, dispatch: ctx });
    await app.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await app.close();
    await queue.close();
    redis.disconnect();
    await db.end();
  });

  beforeEach(async () => {
    resetSurgeCache();
    await db.query(
      "TRUNCATE payment_events, idempotency_keys, order_events, offers, orders, riders, restaurants, users RESTART IDENTITY CASCADE",
    );
    await redis.flushdb();
    await queue.obliterate({ force: true });
  });

  async function user(role: string): Promise<string> {
    const r = await db.query<{ id: string }>(
      "INSERT INTO users (role, name, email, password_hash) VALUES ($1, $1, $2, 'x') RETURNING id",
      [role, `${role}-${Math.random()}@test.invalid`],
    );
    return r.rows[0]!.id;
  }

  async function restaurant(lat: number, lng: number): Promise<string> {
    const r = await db.query<{ id: string }>(
      "INSERT INTO restaurants (user_id, name, lat, lng) VALUES ($1, 'R', $2, $3) RETURNING id",
      [await user("restaurant"), lat, lng],
    );
    return r.rows[0]!.id;
  }

  async function rider(): Promise<string> {
    const r = await db.query<{ id: string }>(
      "INSERT INTO riders (user_id, capacity, active_orders) VALUES ($1, 2, 0) RETURNING id",
      [await user("rider")],
    );
    return r.rows[0]!.id;
  }

  async function readyOrder(restaurantId: string, drop: { lat: number; lng: number }, riderId: string | null = null) {
    const customer = await user("customer");
    const r = await db.query<{ id: string }>(
      `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, items, drop_lat, drop_lng, rider_id)
       VALUES ($1, $2, 'READY', 'PAID', 100, '[]', $3, $4, $5) RETURNING id`,
      [customer, restaurantId, drop.lat, drop.lng, riderId],
    );
    return r.rows[0]!.id;
  }

  it("prefers a rider already carrying a compatible order over a nearer free rider", async () => {
    const restaurantId = await restaurant(R.lat, R.lng);
    const busy = await rider(); // about 1.3 km away, holding an order from the same restaurant
    const free = await rider(); // about 500 m away, carrying nothing

    await readyOrder(restaurantId, { lat: 12.99, lng: 77.59 }, busy);
    await db.query("UPDATE riders SET active_orders = 1 WHERE id = $1", [busy]);

    await pingRider(redis, busy, R.lat + 0.012, R.lng);
    await pingRider(redis, free, R.lat + 0.0045, R.lng);

    const nextOrder = await readyOrder(restaurantId, { lat: 12.991, lng: 77.59 });
    expect(await dispatchOrder(ctx, nextOrder)).toBe("offered");

    const offer = await db.query<{ rider_id: string }>(
      "SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'",
      [nextOrder],
    );
    expect(offer.rows[0]!.rider_id).toBe(busy);
  });

  it("still offers to the nearest rider when nothing is compatible", async () => {
    const restaurantId = await restaurant(R.lat, R.lng);
    const far = await rider();
    const near = await rider();

    // The far rider's order goes to a drop 5 km away, so it is not a compatible batch.
    await readyOrder(restaurantId, { lat: 13.02, lng: 77.59 }, far);
    await db.query("UPDATE riders SET active_orders = 1 WHERE id = $1", [far]);

    await pingRider(redis, far, R.lat + 0.012, R.lng);
    await pingRider(redis, near, R.lat + 0.0045, R.lng);

    const nextOrder = await readyOrder(restaurantId, { lat: 12.991, lng: 77.59 });
    expect(await dispatchOrder(ctx, nextOrder)).toBe("offered");
    const offer = await db.query<{ rider_id: string }>(
      "SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'",
      [nextOrder],
    );
    expect(offer.rows[0]!.rider_id).toBe(near);
  });

  it("surges when waiting orders outnumber online riders, and records the multiplier", async () => {
    const restaurantId = await restaurant(R.lat, R.lng);
    for (let i = 0; i < 3; i++) await readyOrder(restaurantId, { lat: 12.98, lng: 77.6 });
    const solo = await rider();
    await pingRider(redis, solo, R.lat, R.lng);

    const snap = await surgeSnapshot(ctx);
    expect(snap).toMatchObject({ online_riders: 1, unassigned_ready_orders: 3, surging: true, multiplier: SURGE_MULTIPLIER });

    const nextOrder = await readyOrder(restaurantId, { lat: 12.98, lng: 77.6 });
    await dispatchOrder(ctx, nextOrder);
    const row = await db.query<{ surge_multiplier: string }>("SELECT surge_multiplier FROM orders WHERE id = $1", [nextOrder]);
    expect(Number(row.rows[0]!.surge_multiplier)).toBe(SURGE_MULTIPLIER);
  });

  it("exposes the surge state to admins only", async () => {
    const admin = app.jwt.sign({ sub: await user("admin"), role: "admin" });
    const ok = await fetch(`${base}/api/admin/surge`, { headers: { authorization: `Bearer ${admin}` } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ surging: false, multiplier: 1 });

    const customer = app.jwt.sign({ sub: await user("customer"), role: "customer" });
    const denied = await fetch(`${base}/api/admin/surge`, { headers: { authorization: `Bearer ${customer}` } });
    expect(denied.status).toBe(403);
  });
});
