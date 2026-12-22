import type { Redis } from "ioredis";
import { channelFor } from "./publisher.js";

// One shared subscriber connection for every open SSE stream. A connection per stream would
// exhaust Redis Cloud's small free connection limit.
export class TrackingHub {
  private readonly subscriber: Redis;
  private readonly handlers = new Map<string, Set<(message: string) => void>>();

  constructor(redis: Redis) {
    this.subscriber = redis.duplicate();
    this.subscriber.on("message", (channel: string, message: string) => {
      const set = this.handlers.get(channel);
      if (!set) return;
      for (const handler of set) handler(message);
    });
  }

  // Returns an unsubscribe function. The Redis channel is only subscribed while someone watches.
  async watch(orderId: string, handler: (message: string) => void): Promise<() => Promise<void>> {
    const channel = channelFor(orderId);
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
      await this.subscriber.subscribe(channel);
    }
    set.add(handler);
    const mine = set;

    return async () => {
      mine.delete(handler);
      if (mine.size === 0 && this.handlers.get(channel) === mine) {
        this.handlers.delete(channel);
        await this.subscriber.unsubscribe(channel);
      }
    };
  }

  async close(): Promise<void> {
    this.subscriber.disconnect();
  }
}
