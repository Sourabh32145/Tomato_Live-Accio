import { haversineKm, type Point } from "../tracking/geo.js";
import type { DispatchContext } from "./context.js";

// Batching: a rider who already holds a READY order (assigned, not yet picked up) from the same
// restaurant area, with a nearby drop-off, is a good fit for a second order on the same trip.
export const BATCH_RESTAURANT_KM = 0.5;
export const BATCH_DROP_KM = 2;
// A compatible rider is ranked as if they were this many metres closer.
export const BATCH_BONUS_M = 1000;

export async function compatibleRiders(
  ctx: DispatchContext,
  riderIds: string[],
  order: { restaurant: Point; drop: Point },
): Promise<Set<string>> {
  const out = new Set<string>();
  if (riderIds.length === 0) return out;

  const rows = await ctx.db.query<{ rider_id: string; rlat: number; rlng: number; dlat: number; dlng: number }>(
    `SELECT o.rider_id, r.lat AS rlat, r.lng AS rlng, o.drop_lat AS dlat, o.drop_lng AS dlng
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.rider_id = ANY($1::uuid[]) AND o.status = 'READY'`,
    [riderIds],
  );
  for (const row of rows.rows) {
    const nearRestaurant = haversineKm({ lat: row.rlat, lng: row.rlng }, order.restaurant) <= BATCH_RESTAURANT_KM;
    const nearDrop = haversineKm({ lat: row.dlat, lng: row.dlng }, order.drop) <= BATCH_DROP_KM;
    if (nearRestaurant && nearDrop) out.add(row.rider_id);
  }
  return out;
}
