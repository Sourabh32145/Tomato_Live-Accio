import type { FastifyInstance } from "fastify";
import { requireRole } from "../../common/auth.js";
import { SEEN_KEY } from "../riders/locationStore.js";
import type { DispatchContext } from "./context.js";

// Surge: when more READY orders are waiting for a rider than there are online riders, orders are
// marked with a higher multiplier and dispatch searches the wider radius first.
export const SURGE_MULTIPLIER = 1.5;

export interface SurgeSnapshot {
  online_riders: number;
  unassigned_ready_orders: number;
  multiplier: number;
  surging: boolean;
}

export async function surgeSnapshot(ctx: DispatchContext, nowMs = Date.now()): Promise<SurgeSnapshot> {
  const cutoff = nowMs - ctx.config.OFFLINE_AFTER_SECONDS * 1000;
  const online = await ctx.redis.zcount(SEEN_KEY, cutoff, "+inf");
  const demand = (
    await ctx.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL AND payment_status = 'PAID'",
    )
  ).rows[0]!.n;
  const surging = demand > online;
  return {
    online_riders: online,
    unassigned_ready_orders: demand,
    multiplier: surging ? SURGE_MULTIPLIER : 1,
    surging,
  };
}

export async function registerSurgeRoute(app: FastifyInstance, ctx: DispatchContext): Promise<void> {
  app.get(
    "/admin/surge",
    { preHandler: requireRole("admin") },
    async () => surgeSnapshot(ctx),
  );
}
