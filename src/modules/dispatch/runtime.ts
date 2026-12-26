import { Worker, type Job } from "bullmq";
import { withTx } from "../../db/pool.js";
import { sweepOfflineRiders } from "../riders/locationStore.js";
import { addEvent } from "../orders/events.js";
import {
  enqueueDispatch,
  DISPATCH_QUEUE,
  NO_RIDER_ATTEMPTS,
  STALE_AFTER_MINUTES,
  type DispatchContext,
  type DispatchJob,
} from "./context.js";
import { dispatchOrder } from "./matcher.js";
import { expireOffer } from "./expiry.js";

async function handleJob(ctx: DispatchContext, job: Job<DispatchJob>): Promise<void> {
  if (job.data.kind === "offer-timeout") {
    await expireOffer(ctx, job.data.offerId);
    return;
  }

  const orderId = job.data.orderId;
  const result = await dispatchOrder(ctx, orderId);
  if (result !== "no_rider") return;

  // Last attempt: record it on the timeline. The reconciler will still try again later.
  const attempts = job.opts.attempts ?? NO_RIDER_ATTEMPTS;
  if (job.attemptsMade + 1 >= attempts) {
    await withTx(ctx.db, (c) => addEvent(c, orderId, "NO_RIDER_AVAILABLE", null, null, "dispatch"));
    return;
  }
  // Throwing makes BullMQ retry this job after the fixed backoff.
  throw new Error("no rider available yet");
}

// Finds READY orders that have fallen through the cracks (lost job, crashed worker, all offers
// expired with the timer missed) and puts them back on the queue.
export async function reconcile(ctx: DispatchContext): Promise<number> {
  const expired = await ctx.db.query<{ order_id: string }>(
    `UPDATE offers SET status = 'EXPIRED'
     WHERE status = 'PENDING' AND expires_at <= now()
     RETURNING order_id`,
  );

  const stuck = await ctx.db.query<{ id: string }>(
    `SELECT o.id FROM orders o
     WHERE o.status = 'READY' AND o.rider_id IS NULL
       AND o.updated_at < now() - interval '15 seconds'
       AND o.updated_at > now() - ($1 * interval '1 minute')
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
     LIMIT 200`,
    [STALE_AFTER_MINUTES],
  );

  const orderIds = new Set([...expired.rows.map((r) => r.order_id), ...stuck.rows.map((r) => r.id)]);
  for (const orderId of orderIds) await enqueueDispatch(ctx.queue, orderId);
  return orderIds.size;
}

export interface DispatchRuntime {
  close(): Promise<void>;
}

// Starts the queue worker, the offline sweeper and the reconciler. Kept out of buildApp so the
// HTTP app can be built in tests without starting background loops.
export function startDispatchRuntime(ctx: DispatchContext): DispatchRuntime {
  const worker = new Worker<DispatchJob>(DISPATCH_QUEUE, (job) => handleJob(ctx, job), {
    connection: ctx.redis.duplicate({ maxRetriesPerRequest: null }),
    concurrency: 10,
  });
  worker.on("error", (err) => console.error("dispatch worker error", err.message));

  const sweeper = setInterval(() => {
    sweepOfflineRiders(ctx.redis, ctx.config.OFFLINE_AFTER_SECONDS).catch((err) =>
      console.error("offline sweeper failed", err.message),
    );
  }, 10_000);

  const reconciler = setInterval(() => {
    reconcile(ctx).catch((err) => console.error("reconciler failed", err.message));
  }, 15_000);

  return {
    async close() {
      clearInterval(sweeper);
      clearInterval(reconciler);
      await worker.close();
    },
  };
}
