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

// Cached for a few seconds per dispatch context: every dispatch reads it, and a fresh count per
// dispatch costs CPU on a small instance. Surge changes slowly, so a few seconds of staleness is fine.
const SURGE_CACHE_MS = 5000;
let cache = new WeakMap<DispatchContext, { at: number; value: SurgeSnapshot }>();

export function resetSurgeCache(): void {
  cache = new WeakMap();
}

export async function surgeSnapshot(ctx: DispatchContext, nowMs = Date.now()): Promise<SurgeSnapshot> {
  const hit = cache.get(ctx);
  if (hit && nowMs - hit.at < SURGE_CACHE_MS) return hit.value;

  const cutoff = nowMs - ctx.config.OFFLINE_AFTER_SECONDS * 1000;
  const online = await ctx.redis.zcount(SEEN_KEY, cutoff, "+inf");
  const demand = (
    await ctx.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL AND payment_status = 'PAID'",
    )
  ).rows[0]!.n;
  const surging = demand > online;
  const value: SurgeSnapshot = {
    online_riders: online,
    unassigned_ready_orders: demand,
    multiplier: surging ? SURGE_MULTIPLIER : 1,
    surging,
  };
  cache.set(ctx, { at: nowMs, value });
  return value;
}

export async function registerSurgeRoute(app: FastifyInstance, ctx: DispatchContext): Promise<void> {
  app.get(
    "/admin/surge",
    { preHandler: requireRole("admin") },
    async () => surgeSnapshot(ctx),
  );
}
