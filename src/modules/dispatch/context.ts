import type { Redis } from "ioredis";
import { Queue } from "bullmq";
import type { Config } from "../../config.js";
import type { Db } from "../../db/pool.js";

export const DISPATCH_QUEUE = "dispatch";

export type DispatchJob =
  | { kind: "dispatch"; orderId: string }
  | { kind: "offer-timeout"; offerId: string };

// Everything the dispatch side needs, passed in so tests can build their own.
export interface DispatchContext {
  db: Db;
  redis: Redis;
  queue: Queue<DispatchJob>;
  config: Config;
}

// A ready order with no rider is retried every 2 seconds for about a minute. After that the
// reconciler keeps re-queuing it every 15 seconds, so it is still picked up when a rider comes online.
export const NO_RIDER_ATTEMPTS = 30;

// READY orders with no rider stop being re-queued this long after they became READY. The restaurant
// can still cancel them. Without this limit, old unclaimed orders keep the queue busy forever.
export const STALE_AFTER_MINUTES = 30;

// One dispatch job per order at a time. A second enqueue for the same order is ignored while the
// first is still waiting, delayed or running, so the reconciler cannot pile up duplicate retries.
export function dispatchJobId(orderId: string): string {
  return `dispatch-${orderId}`;
}

export async function enqueueDispatch(queue: Queue<DispatchJob>, orderId: string, delayMs = 0): Promise<void> {
  await queue.add(
    "dispatch",
    { kind: "dispatch", orderId },
    {
      jobId: dispatchJobId(orderId),
      delay: delayMs,
      attempts: NO_RIDER_ATTEMPTS,
      backoff: { type: "fixed", delay: 2000 },
      // Finished jobs are removed at once, so the reconciler can queue the order again later.
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
}

export async function scheduleOfferExpiry(queue: Queue<DispatchJob>, offerId: string, delayMs: number): Promise<void> {
  await queue.add(
    "offer-timeout",
    { kind: "offer-timeout", offerId },
    {
      delay: delayMs,
      attempts: 3,
      backoff: { type: "fixed", delay: 1000 },
      removeOnComplete: 1000,
      removeOnFail: 1000,
    },
  );
}
