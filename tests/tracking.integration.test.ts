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
import { pingRider } from "../src/modules/riders/locationStore.js";

// Needs a throwaway Postgres and a throwaway Redis. Never point these at hosted services.
const TEST_DB = process.env.TEST_DATABASE_URL;
const TEST_REDIS = process.env.TEST_REDIS_URL;
const describeDb = TEST_DB && TEST_REDIS ? describe : describe.skip;

if (TEST_DB && (TEST_DB.includes("neon.tech") || process.env.NODE_ENV === "production")) {
  throw new Error("Refusing to run tracking tests against a hosted or production database");
}

const CENTRE = { lat: 12.97, lng: 77.59 };

interface Frame {
  event: string;
  data: Record<string, unknown>;
}

// Reads SSE frames from a streaming fetch response, one at a time.
class SseReader {
  private buffer = "";
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private decoder = new TextDecoder();

  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
  }

  async next(timeoutMs = 5000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const end = this.buffer.indexOf("\n\n");
      if (end !== -1) {
        const block = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event && data) return { event, data: JSON.parse(data) as Record<string, unknown> };
        continue; // comment or heartbeat block
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("timed out waiting for an SSE event");
      const chunk = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), remaining)),
      ]);
      if (chunk.done) throw new Error("stream ended");
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }

  async cancel() {
    await this.reader.cancel().catch(() => undefined);
  }
}

describeDb("live tracking over SSE (integration)", () => {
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
      JWT_SECRET: "tracking-test-secret-value",
      WEBHOOK_SECRET: "whsec_tracking_test",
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
    await db.query(
      "TRUNCATE payment_events, idempotency_keys, order_events, offers, orders, riders, restaurants, users RESTART IDENTITY CASCADE",
    );
    await redis.flushdb();
    await queue.obliterate({ force: true });
  });

  // One rider, one restaurant, two customers, all near CENTRE.
  async function evalActors() {
    const res = await app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: { riders: 1, restaurants: 1, customers: 2, near: CENTRE, rider_capacity: 2 },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      riders: { id: string; token: string }[];
      restaurants: { id: string; token: string }[];
      customers: { id: string; token: string }[];
    };
  }

  // A paid READY order, dispatched to the rider and accepted over HTTP.
  async function assignedOrder() {
    const a = await evalActors();
    const rider = a.riders[0]!;
    const customer = a.customers[0]!;
    const restaurant = a.restaurants[0]!;

    const order = await db.query<{ id: string }>(
      `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, items, drop_lat, drop_lng)
       VALUES ($1, $2, 'READY', 'PAID', 100, '[]', $3, $4)
       RETURNING id`,
      [customer.id, restaurant.id, CENTRE.lat + 0.01, CENTRE.lng],
    );
    const orderId = order.rows[0]!.id;

    await pingRider(redis, rider.id, CENTRE.lat, CENTRE.lng);
    expect(await dispatchOrder(ctx, orderId)).toBe("offered");

    const offers = await app.inject({
      method: "GET",
      url: `/api/riders/${rider.id}/offers`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    const offerId = (offers.json() as { offers: { offer_id: string }[] }).offers[0]!.offer_id;
    const accepted = await app.inject({
      method: "POST",
      url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(accepted.statusCode).toBe(200);
    return { orderId, rider, customer, other: a.customers[1]! };
  }

  it("sends a snapshot, then live location with an ETA and status changes", async () => {
    const { orderId, rider, customer } = await assignedOrder();

    const res = await fetch(`${base}/api/orders/${orderId}/track?token=${customer.token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const sse = new SseReader(res.body!);

    try {
      const snap = await sse.next();
      expect(snap.event).toBe("snapshot");
      expect(snap.data.rider_id).toBe(rider.id);
      expect((snap.data.order as { status: string }).status).toBe("READY");

      // The rider pings: the watcher gets a location event with an ETA.
      const ping = await app.inject({
        method: "POST",
        url: `/api/riders/${rider.id}/location`,
        headers: { authorization: `Bearer ${rider.token}` },
        payload: { lat: CENTRE.lat, lng: CENTRE.lng },
      });
      expect(ping.statusCode).toBe(200);
      const loc = await sse.next();
      expect(loc.event).toBe("location");
      expect(loc.data.status).toBe("READY");
      expect(typeof loc.data.eta_seconds).toBe("number");

      // The rider collects the order: the watcher gets a status event.
      const move = await app.inject({
        method: "POST",
        url: `/api/orders/${orderId}/status`,
        headers: { authorization: `Bearer ${rider.token}` },
        payload: { status: "PICKED_UP" },
      });
      expect(move.statusCode).toBe(200);
      const status = await sse.next();
      expect(status.event).toBe("status");
      expect(status.data.status).toBe("PICKED_UP");

      // Delivery releases the rider's capacity slot, so the rider can take another order.
      const delivered = await app.inject({
        method: "POST",
        url: `/api/orders/${orderId}/status`,
        headers: { authorization: `Bearer ${rider.token}` },
        payload: { status: "DELIVERED" },
      });
      expect(delivered.statusCode).toBe(200);
      const slots = await db.query<{ active_orders: number }>("SELECT active_orders FROM riders WHERE id = $1", [rider.id]);
      expect(slots.rows[0]!.active_orders).toBe(0);
    } finally {
      await sse.cancel();
    }
  });

  it("hides the stream from other customers with 404", async () => {
    const { orderId, other } = await assignedOrder();
    const res = await fetch(`${base}/api/orders/${orderId}/track?token=${other.token}`);
    expect(res.status).toBe(404);
    await res.body?.cancel();
  });

  it("rejects a stream with no token", async () => {
    const { orderId } = await assignedOrder();
    const res = await fetch(`${base}/api/orders/${orderId}/track`);
    expect(res.status).toBe(401);
    await res.body?.cancel();
  });

  it("serves the tracking page", async () => {
    const res = await fetch(`${base}/track`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("EventSource");
  });
});
