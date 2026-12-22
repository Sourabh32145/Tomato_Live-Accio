import type { Redis } from "ioredis";

// Rider positions live only in Redis: one GEO set for positions, one sorted set of last-ping times.
// Pings never touch Postgres, which is what keeps location writes cheap at 50k orders a day.
export const GEO_KEY = "riders:geo";
export const SEEN_KEY = "riders:seen";

export async function pingRider(
  redis: Redis,
  riderId: string,
  lat: number,
  lng: number,
  nowMs = Date.now(),
): Promise<void> {
  // One round trip: GEO position plus last-seen time.
  await redis.multi().geoadd(GEO_KEY, lng, lat, riderId).zadd(SEEN_KEY, nowMs, riderId).exec();
}

export interface NearbyRider {
  riderId: string;
  distanceM: number;
}

// Nearest-first riders within radius who have pinged recently. Stale riders are filtered at
// query time, so a rider silent for 60 seconds is never picked, even before the sweeper runs.
export async function nearbyOnlineRiders(
  redis: Redis,
  lat: number,
  lng: number,
  radiusM: number,
  offlineAfterSec: number,
  nowMs = Date.now(),
  limit = 50,
): Promise<NearbyRider[]> {
  const raw = (await redis.call(
    "GEOSEARCH",
    GEO_KEY,
    "FROMLONLAT",
    String(lng),
    String(lat),
    "BYRADIUS",
    String(radiusM),
    "m",
    "ASC",
    "COUNT",
    String(limit),
    "WITHDIST",
  )) as [string, string][];
  if (raw.length === 0) return [];

  const pipe = redis.pipeline();
  for (const [riderId] of raw) pipe.zscore(SEEN_KEY, riderId);
  const scores = await pipe.exec();

  const cutoff = nowMs - offlineAfterSec * 1000;
  const online: NearbyRider[] = [];
  raw.forEach(([riderId, dist], i) => {
    const entry = scores?.[i];
    const ts = entry && !entry[0] && entry[1] !== null ? Number(entry[1]) : NaN;
    if (Number.isFinite(ts) && ts >= cutoff) online.push({ riderId, distanceM: Number(dist) });
  });
  return online;
}

// Removes riders silent for longer than the offline threshold. Returns the ids it removed.
export async function sweepOfflineRiders(
  redis: Redis,
  offlineAfterSec: number,
  nowMs = Date.now(),
): Promise<string[]> {
  const cutoff = nowMs - offlineAfterSec * 1000;
  const stale = await redis.zrangebyscore(SEEN_KEY, "-inf", cutoff);
  if (stale.length === 0) return [];
  await redis.multi().zrem(GEO_KEY, ...stale).zrem(SEEN_KEY, ...stale).exec();
  return stale;
}
