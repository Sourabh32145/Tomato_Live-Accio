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
import { expireOffer } from "../src/modules/dispatch/expiry.js";
import { enqueueDispatch } from "../src/modules/dispatch/context.js";
import { reconcile, startDispatchRuntime } from "../src/modules/dispatch/runtime.js";
import { GEO_KEY, SEEN_KEY, pingRider, sweepOfflineRiders } from "../src/modules/riders/locationStore.js";
import { acceptOffer } from "../src/modules/riders/service.js";
import { AppError } from "../src/common/errors.js";

// Needs both a throwaway Postgres and a throwaway Redis. Never point these at hosted services.
const TEST_DB = process.env.TEST_DATABASE_URL;
const TEST_REDIS = process.env.TEST_REDIS_URL;
const describeDb = TEST_DB && TEST_REDIS ? describe : describe.skip;

if (TEST_DB && (TEST_DB.includes("neon.tech") || process.env.NODE_ENV === "production")) {
  throw new Error("Refusing to run dispatch tests against a hosted or production database");
}

const CENTRE = { lat: 12.97, lng: 77.59 };

describeDb("dispatch under concurrency (integration)", () => {
  let app: FastifyInstance;
  let db: Db;
  let redis: Redis;
  let queue: Queue<DispatchJob>;
  let ctx: DispatchContext;

  beforeAll(async () => {
    await migrate(TEST_DB!);
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_DB!,
      REDIS_URL: TEST_REDIS!,
      JWT_SECRET: "dispatch-test-secret-value",
      WEBHOOK_SECRET: "whsec_dispatch_test",
      EVAL_MODE: "true",
    });
    db = createPool(TEST_DB!);
    redis = new Redis(TEST_REDIS!, { maxRetriesPerRequest: 3 });
    queue = new Queue<DispatchJob>(DISPATCH_QUEUE, { connection: redis });
    ctx = { db, redis, queue, config };
    app = await buildApp({ config, db, dispatch: ctx });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await queue.close();
    redis.disconnect();
    await db.end();
  });

  beforeEach(async () => {
    await db.query(
      "TRUNCATE payment_events, idempotency_keys, order_events, offers, orders, riders, restaurants, users RESTART IDENTITY CASCADE",
    );
    await redis.flushdb();
    await queue.obliterate({ force: true });
  });

  async function eval_(riders: number, capacity = 2, customers = 1) {
    const res = await app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: { riders, restaurants: 1, customers, near: CENTRE, rider_capacity: capacity },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      riders: { id: string; token: string; capacity: number }[];
      restaurants: { id: string; token: string }[];
      customers: { id: string; token: string }[];
    };
  }

  // A READY, paid order, inserted directly so the tests focus on dispatch.
  async function readyOrder(restaurantId: string, customerId: string): Promise<string> {
    const r = await db.query<{ id: string }>(
      `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, items, drop_lat, drop_lng)
       VALUES ($1, $2, 'READY', 'PAID', 100, '[]', 1.30, 103.86) RETURNING id`,
      [customerId, restaurantId],
    );
    return r.rows[0]!.id;
  }

  async function riderUserId(riderId: string): Promise<string> {
    return (await db.query<{ user_id: string }>("SELECT user_id FROM riders WHERE id = $1", [riderId])).rows[0]!.user_id;
  }

  async function pendingOffers(orderId: string) {
    return (
      await db.query<{ id: string; rider_id: string; status: string }>(
        "SELECT id, rider_id, status FROM offers WHERE order_id = $1 AND status = 'PENDING'",
        [orderId],
      )
    ).rows;
  }

  it("two or more dispatchers racing on one order create exactly one live offer", async () => {
    const a = await eval_(3, 2);
    const orderId = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    for (const r of a.riders) await pingRider(redis, r.id, CENTRE.lat, CENTRE.lng);

    const results = await Promise.all([1, 2, 3, 4].map(() => dispatchOrder(ctx, orderId)));

    expect(results.filter((r) => r === "offered")).toHaveLength(1);
    expect(await pendingOffers(orderId)).toHaveLength(1);
  });

  it("50 parallel accepts on one offer: exactly one rider wins", async () => {
    const a = await eval_(1, 2);
    const orderId = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    await pingRider(redis, a.riders[0]!.id, CENTRE.lat, CENTRE.lng);
    expect(await dispatchOrder(ctx, orderId)).toBe("offered");

    const [offer] = await pendingOffers(orderId);
    const riderId = offer!.rider_id;
    const userId = await riderUserId(riderId);

    const settled = await Promise.allSettled(
      Array.from({ length: 50 }, () => acceptOffer(db, { userId, role: "rider" }, riderId, offer!.id)),
    );
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);

    const order = (await db.query<{ rider_id: string }>("SELECT rider_id FROM orders WHERE id = $1", [orderId])).rows[0];
    expect(order!.rider_id).toBe(riderId);
    const rider = (await db.query<{ active_orders: number }>("SELECT active_orders FROM riders WHERE id = $1", [riderId])).rows[0];
    expect(rider!.active_orders).toBe(1);
  });

  it("a rider at capacity is never offered a second order", async () => {
    const a = await eval_(1, 1);
    const first = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    const second = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    await pingRider(redis, a.riders[0]!.id, CENTRE.lat, CENTRE.lng);

    expect(await dispatchOrder(ctx, first)).toBe("offered");
    const [offer] = await pendingOffers(first);
    await acceptOffer(db, { userId: await riderUserId(a.riders[0]!.id), role: "rider" }, a.riders[0]!.id, offer!.id);

    // Rider is now full, so the second order finds nobody.
    expect(await dispatchOrder(ctx, second)).toBe("no_rider");
    expect(await pendingOffers(second)).toHaveLength(0);
  });

  it("a late accept gets OFFER_EXPIRED", async () => {
    const a = await eval_(1, 2);
    const orderId = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    await pingRider(redis, a.riders[0]!.id, CENTRE.lat, CENTRE.lng);
    await dispatchOrder(ctx, orderId);
    const [offer] = await pendingOffers(orderId);
    await db.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1", [offer!.id]);

    const riderId = offer!.rider_id;
    const err = await acceptOffer(db, { userId: await riderUserId(riderId), role: "rider" }, riderId, offer!.id).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("OFFER_EXPIRED");
  });

  it("when the deadline has passed, the timeout expires the offer and the accept is refused", async () => {
    const a = await eval_(2, 2);
    const orderId = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    for (const r of a.riders) await pingRider(redis, r.id, CENTRE.lat, CENTRE.lng);
    await dispatchOrder(ctx, orderId);
    const [offer] = await pendingOffers(orderId);
    await db.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1", [offer!.id]);

    expect(await expireOffer(ctx, offer!.id)).toBe("expired");
    const status = (await db.query<{ status: string }>("SELECT status FROM offers WHERE id = $1", [offer!.id])).rows[0];
    expect(status!.status).toBe("EXPIRED");

    // Expiry hands the order back to the queue. No worker runs in this test, so we run the
    // dispatch step the worker would run, and the order goes to the other rider.
    const counts = await queue.getJobCounts("wait", "delayed");
    expect(counts.wait + counts.delayed).toBeGreaterThan(0);
    expect(await dispatchOrder(ctx, orderId)).toBe("offered");
    const next = await pendingOffers(orderId);
    expect(next).toHaveLength(1);
    expect(next[0]!.rider_id).not.toBe(offer!.rider_id);
  });

  it("accept and timeout racing before the deadline: the accept wins, the timeout does nothing", async () => {
    const a = await eval_(1, 2);
    const orderId = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    await pingRider(redis, a.riders[0]!.id, CENTRE.lat, CENTRE.lng);
    await dispatchOrder(ctx, orderId);
    const [offer] = await pendingOffers(orderId);
    const riderId = offer!.rider_id;
    const userId = await riderUserId(riderId);

    const [acc, exp] = await Promise.allSettled([
      acceptOffer(db, { userId, role: "rider" }, riderId, offer!.id),
      expireOffer(ctx, offer!.id),
    ]);
    expect(acc.status).toBe("fulfilled");
    expect(exp.status === "fulfilled" && exp.value).toBe("noop");
    const status = (await db.query<{ status: string }>("SELECT status FROM offers WHERE id = $1", [offer!.id])).rows[0];
    expect(status!.status).toBe("ACCEPTED");
  });

  it("riders silent for more than 60 seconds are not dispatched to", async () => {
    const a = await eval_(2, 2);
    const orderId = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    const [online, silent] = a.riders;
    await pingRider(redis, online!.id, CENTRE.lat, CENTRE.lng);
    await pingRider(redis, silent!.id, CENTRE.lat, CENTRE.lng, Date.now() - 120_000);

    expect(await dispatchOrder(ctx, orderId)).toBe("offered");
    const [offer] = await pendingOffers(orderId);
    expect(offer!.rider_id).toBe(online!.id);
  });

  it("the sweeper removes riders silent for 60 seconds from the location store", async () => {
    const a = await eval_(2, 2);
    const [gone, here] = a.riders;
    await pingRider(redis, gone!.id, CENTRE.lat, CENTRE.lng, Date.now() - 120_000);
    await pingRider(redis, here!.id, CENTRE.lat, CENTRE.lng);

    const removed = await sweepOfflineRiders(redis, 60);
    expect(removed).toEqual([gone!.id]);
    expect(await redis.zscore(GEO_KEY, gone!.id)).toBeNull();
    expect(await redis.zscore(SEEN_KEY, gone!.id)).toBeNull();
    expect(await redis.zscore(GEO_KEY, here!.id)).not.toBeNull();
  });

  it("mini simulation: 10 riders, 15 orders dispatched concurrently with no double assignment and no overload", async () => {
    const a = await eval_(10, 2);
    const orders: string[] = [];
    for (let i = 0; i < 15; i++) orders.push(await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id));
    for (const r of a.riders) await pingRider(redis, r.id, CENTRE.lat, CENTRE.lng);

    await Promise.all(orders.map((o) => dispatchOrder(ctx, o)));

    // Every order has exactly one live offer.
    for (const o of orders) expect(await pendingOffers(o)).toHaveLength(1);

    // No rider has more live offers plus assigned orders than their capacity.
    const overloaded = await db.query(
      `SELECT r.id FROM riders r
       WHERE r.active_orders + (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING') > r.capacity`,
    );
    expect(overloaded.rowCount).toBe(0);
  });

  it("the queue worker picks up a READY order and makes an offer", async () => {
    const a = await eval_(1, 2);
    const orderId = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    await pingRider(redis, a.riders[0]!.id, CENTRE.lat, CENTRE.lng);

    const runtime = startDispatchRuntime(ctx);
    try {
      await enqueueDispatch(queue, orderId);
      let offers: { id: string }[] = [];
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && offers.length === 0) {
        offers = await pendingOffers(orderId);
        if (offers.length === 0) await new Promise((r) => setTimeout(r, 100));
      }
      expect(offers).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  }, 20_000);

  it("the reconciler re-queues a READY order that has been waiting with no offer", async () => {
    const a = await eval_(1, 2);
    const orderId = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    await db.query("UPDATE orders SET updated_at = now() - interval '1 minute' WHERE id = $1", [orderId]);

    expect(await reconcile(ctx)).toBe(1);
    const counts = await queue.getJobCounts("wait", "delayed");
    expect(counts.wait + counts.delayed).toBeGreaterThan(0);
  });

  it("enqueueing the same order twice leaves one dispatch job", async () => {
    const a = await eval_(1, 2);
    const orderId = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    await enqueueDispatch(queue, orderId, 60_000);
    await enqueueDispatch(queue, orderId, 60_000);
    const counts = await queue.getJobCounts("wait", "delayed");
    expect(counts.wait + counts.delayed).toBe(1);
  });

  it("the reconciler leaves READY orders alone once they are older than 30 minutes", async () => {
    const a = await eval_(1, 2);
    const orderId = await readyOrder(a.restaurants[0]!.id, a.customers[0]!.id);
    await db.query("UPDATE orders SET updated_at = now() - interval '45 minutes' WHERE id = $1", [orderId]);
    expect(await reconcile(ctx)).toBe(0);
  });

  it("the location route accepts latitude/longitude as well as lat/lng", async () => {
    const a = await eval_(1, 2);
    const rider = a.riders[0]!;
    const res = await app.inject({
      method: "POST",
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { latitude: CENTRE.lat, longitude: CENTRE.lng },
    });
    expect(res.statusCode).toBe(200);
    expect(await redis.zscore(GEO_KEY, rider.id)).not.toBeNull();
  });

  it("GET /api/restaurants needs a login and lists restaurant ids", async () => {
    const a = await eval_(1, 2);
    const anon = await app.inject({ method: "GET", url: "/api/restaurants" });
    expect(anon.statusCode).toBe(401);

    const res = await app.inject({
      method: "GET",
      url: "/api/restaurants",
      headers: { authorization: `Bearer ${a.customers[0]!.token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { restaurants: { id: string }[] };
    expect(body.restaurants.map((r) => r.id)).toContain(a.restaurants[0]!.id);
  });

  it("POST /api/riders/:id/location: the rider can ping, another rider cannot", async () => {
    const a = await eval_(2, 2);
    const [mine, theirs] = a.riders;
    const ok = await app.inject({
      method: "POST",
      url: `/api/riders/${mine!.id}/location`,
      headers: { authorization: `Bearer ${mine!.token}` },
      payload: { lat: CENTRE.lat, lng: CENTRE.lng },
    });
    expect(ok.statusCode).toBe(200);
    expect(await redis.zscore(GEO_KEY, mine!.id)).not.toBeNull();

    const forbidden = await app.inject({
      method: "POST",
      url: `/api/riders/${theirs!.id}/location`,
      headers: { authorization: `Bearer ${mine!.token}` },
      payload: { lat: CENTRE.lat, lng: CENTRE.lng },
    });
    expect(forbidden.statusCode).toBe(403);
  });
});
