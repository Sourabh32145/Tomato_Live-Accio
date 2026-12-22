import { withTx } from "../../db/pool.js";
import { addEvent } from "../orders/events.js";
import { nearbyOnlineRiders } from "../riders/locationStore.js";
import { scheduleOfferExpiry, type DispatchContext } from "./context.js";
import { BATCH_BONUS_M, compatibleRiders } from "./batching.js";
import { surgeSnapshot } from "./surge.js";

export type DispatchResult = "offered" | "nothing_to_do" | "no_rider";

// Search widens from the configured radius to 5 km and then 8 km.
export function searchRadii(baseMeters: number): number[] {
  return [...new Set([baseMeters, Math.max(baseMeters, 5000), Math.max(baseMeters, 8000)])];
}

type TryOutcome = "offered" | "full" | "skip" | "order_taken";

// Makes one offer to one rider, inside a transaction. The rider row is locked, so two offers
// to the same rider cannot both pass the capacity check. The partial unique index on offers
// stops a second live offer for the same order, even if two workers race.
async function tryOffer(ctx: DispatchContext, orderId: string, riderId: string): Promise<TryOutcome> {
  try {
    const result = await withTx(ctx.db, async (c) => {
      const rider = (
        await c.query<{ capacity: number; active_orders: number }>(
          "SELECT capacity, active_orders FROM riders WHERE id = $1 FOR UPDATE",
          [riderId],
        )
      ).rows[0];
      if (!rider) return "full" as const;

      // Pending offers reserve capacity, so a rider is never over-offered.
      const pending = (
        await c.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM offers WHERE rider_id = $1 AND status = 'PENDING'",
          [riderId],
        )
      ).rows[0]!.n;
      if (rider.active_orders + pending >= rider.capacity) return "full" as const;

      const inserted = await c.query<{ id: string }>(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', now() + ($3 * interval '1 second'))
         RETURNING id`,
        [orderId, riderId, ctx.config.OFFER_TTL_SECONDS],
      );
      const offerId = inserted.rows[0]!.id;
      await addEvent(c, orderId, "OFFER_SENT", null, null, "dispatch", { rider_id: riderId, offer_id: offerId });
      return { offerId };
    });

    if (typeof result === "string") return result;
    await scheduleOfferExpiry(ctx.queue, result.offerId, ctx.config.OFFER_TTL_SECONDS * 1000);
    return "offered";
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    if (e.code === "23505") {
      // Another worker already has a live offer for this order: stop, it is handled.
      if (e.constraint === "offers_pending_per_order") return "order_taken";
      // This rider was already offered this order in the past: skip them.
      return "skip";
    }
    throw err;
  }
}

// Offers a READY order to the nearest free, online rider. Returns what happened.
export async function dispatchOrder(ctx: DispatchContext, orderId: string): Promise<DispatchResult> {
  const row = (
    await ctx.db.query<{ status: string; rider_id: string | null; lat: number; lng: number; drop_lat: number; drop_lng: number }>(
      `SELECT o.status, o.rider_id, r.lat, r.lng, o.drop_lat, o.drop_lng
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId],
    )
  ).rows[0];
  if (!row || row.status !== "READY" || row.rider_id) return "nothing_to_do";

  const live = await ctx.db.query("SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING' LIMIT 1", [orderId]);
  if (live.rowCount) return "nothing_to_do";

  // Riders who were already offered this order, in any state, are never offered it again.
  const previously = new Set(
    (await ctx.db.query<{ rider_id: string }>("SELECT rider_id FROM offers WHERE order_id = $1", [orderId])).rows.map(
      (r) => r.rider_id,
    ),
  );

  // Surge: record the multiplier on the order, and when surging start the search at 5 km.
  const surge = await surgeSnapshot(ctx);
  await ctx.db.query("UPDATE orders SET surge_multiplier = $1 WHERE id = $2", [surge.multiplier, orderId]);
  const base = surge.surging ? Math.max(ctx.config.DISPATCH_RADIUS_METERS, 5000) : ctx.config.DISPATCH_RADIUS_METERS;

  const tried = new Set<string>();
  for (const radius of searchRadii(base)) {
    const nearby = await nearbyOnlineRiders(
      ctx.redis,
      row.lat,
      row.lng,
      radius,
      ctx.config.OFFLINE_AFTER_SECONDS,
    );
    const candidates = nearby.filter((n) => !previously.has(n.riderId) && !tried.has(n.riderId));
    // Batching: riders already carrying a compatible order are tried first.
    const batchable = await compatibleRiders(
      ctx,
      candidates.map((c) => c.riderId),
      {
        restaurant: { lat: row.lat, lng: row.lng },
        drop: { lat: row.drop_lat, lng: row.drop_lng },
      },
    );
    const ranked = [...candidates].sort(
      (a, b) =>
        a.distanceM - (batchable.has(a.riderId) ? BATCH_BONUS_M : 0) -
        (b.distanceM - (batchable.has(b.riderId) ? BATCH_BONUS_M : 0)),
    );
    for (const { riderId } of ranked) {
      if (tried.has(riderId)) continue;
      tried.add(riderId);
      const outcome = await tryOffer(ctx, orderId, riderId);
      if (outcome === "offered") return "offered";
      if (outcome === "order_taken") return "nothing_to_do";
    }
  }
  return "no_rider";
}
