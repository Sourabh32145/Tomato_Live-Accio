import type { DispatchContext } from "../dispatch/context.js";
import { etaSeconds, DEFAULT_SPEED_KMH, nextSpeed, type Point, type Route } from "./geo.js";

// Redis keys used for live tracking. Nothing here touches Postgres on the rider ping path.
export const routeKey = (orderId: string) => `order:${orderId}:route`;
export const riderOrdersKey = (riderId: string) => `rider:${riderId}:orders`;
export const riderPosKey = (riderId: string) => `rider:${riderId}:pos`;
export const channelFor = (orderId: string) => `order:${orderId}`;

const TERMINAL = new Set(["DELIVERED", "CANCELLED"]);

export interface RouteHash extends Route {
  rider: string;
}

function parseRoute(h: Record<string, string>): RouteHash | null {
  if (!h.status || !h.dlat || !h.dlng) return null;
  return {
    status: h.status,
    rider: h.rider ?? "",
    rlat: h.rlat !== undefined ? Number(h.rlat) : undefined,
    rlng: h.rlng !== undefined ? Number(h.rlng) : undefined,
    dlat: Number(h.dlat),
    dlng: Number(h.dlng),
  };
}

export interface LocationMessage {
  type: "location";
  order_id: string;
  rider_id: string;
  lat: number;
  lng: number;
  at: number;
  eta_seconds: number | null;
  status: string;
}

export interface StatusMessage {
  type: "status";
  order_id: string;
  status: string;
  rider_id: string | null;
  at: number;
}

async function publish(ctx: DispatchContext, orderId: string, msg: LocationMessage | StatusMessage) {
  await ctx.redis.publish(channelFor(orderId), JSON.stringify(msg));
}

// Called when an offer is accepted: caches the route so pings can compute ETAs without SQL.
export async function onAssigned(ctx: DispatchContext, orderId: string, riderId: string): Promise<void> {
  const row = (
    await ctx.db.query<{ status: string; rlat: number; rlng: number; dlat: number; dlng: number }>(
      `SELECT o.status, r.lat AS rlat, r.lng AS rlng, o.drop_lat AS dlat, o.drop_lng AS dlng
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId],
    )
  ).rows[0];
  if (!row) return;

  await ctx.redis.hset(routeKey(orderId), {
    status: row.status,
    rider: riderId,
    rlat: row.rlat,
    rlng: row.rlng,
    dlat: row.dlat,
    dlng: row.dlng,
  });
  await ctx.redis.sadd(riderOrdersKey(riderId), orderId);
  await publish(ctx, orderId, {
    type: "status",
    order_id: orderId,
    status: row.status,
    rider_id: riderId,
    at: Date.now(),
  });
}

// Called after every status change: keeps the cached route current and tells watchers.
export async function onStatusChange(ctx: DispatchContext, orderId: string, status: string): Promise<void> {
  const key = routeKey(orderId);
  const existing = await ctx.redis.hgetall(key);
  const rider = existing.rider ?? null;
  if (existing.status) {
    await ctx.redis.hset(key, "status", status);
    if (rider && TERMINAL.has(status)) await ctx.redis.srem(riderOrdersKey(rider), orderId);
  }
  await publish(ctx, orderId, { type: "status", order_id: orderId, status, rider_id: rider, at: Date.now() });
}

// Called on every rider ping. Redis only: position, smoothed speed, then one message per live order.
export async function onPing(ctx: DispatchContext, riderId: string, lat: number, lng: number, nowMs: number): Promise<void> {
  const { redis } = ctx;
  const pos = await redis.hgetall(riderPosKey(riderId));
  const prev = pos.at ? { lat: Number(pos.lat), lng: Number(pos.lng), at: Number(pos.at) } : null;
  const speed = nextSpeed(pos.speed ? Number(pos.speed) : null, prev, { lat, lng, at: nowMs });
  await redis.hset(riderPosKey(riderId), { lat, lng, at: nowMs, speed });

  const orderIds = await redis.smembers(riderOrdersKey(riderId));
  if (orderIds.length === 0) return;

  const pipe = redis.pipeline();
  for (const id of orderIds) pipe.hgetall(routeKey(id));
  const results = await pipe.exec();

  const sends: Promise<void>[] = [];
  orderIds.forEach((orderId, i) => {
    const hash = results?.[i]?.[1] as Record<string, string> | undefined;
    const route = hash ? parseRoute(hash) : null;
    if (!route) return;
    sends.push(
      publish(ctx, orderId, {
        type: "location",
        order_id: orderId,
        rider_id: riderId,
        lat,
        lng,
        at: nowMs,
        eta_seconds: etaSeconds({ lat, lng }, route, speed),
        status: route.status,
      }),
    );
  });
  await Promise.all(sends);
}

// The first event a watcher receives: current status, rider position and ETA.
export async function snapshot(ctx: DispatchContext, orderId: string) {
  const hash = await ctx.redis.hgetall(routeKey(orderId));
  const route = parseRoute(hash);
  if (!route || !route.rider) return { rider_id: null, location: null, eta_seconds: null };

  const pos = await ctx.redis.hgetall(riderPosKey(route.rider));
  if (!pos.at) return { rider_id: route.rider, location: null, eta_seconds: null };

  const here: Point = { lat: Number(pos.lat), lng: Number(pos.lng) };
  const speed = pos.speed ? Number(pos.speed) : DEFAULT_SPEED_KMH;
  return {
    rider_id: route.rider,
    location: { lat: here.lat, lng: here.lng, at: Number(pos.at) },
    eta_seconds: etaSeconds(here, route, speed),
  };
}
