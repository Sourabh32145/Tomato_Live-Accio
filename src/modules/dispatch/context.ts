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

export async function enqueueDispatch(queue: Queue<DispatchJob>, orderId: string, delayMs = 0): Promise<void> {
  await queue.add(
    "dispatch",
    { kind: "dispatch", orderId },
    {
      delay: delayMs,
      attempts: NO_RIDER_ATTEMPTS,
      backoff: { type: "fixed", delay: 2000 },
      removeOnComplete: 1000,
      removeOnFail: 1000,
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
