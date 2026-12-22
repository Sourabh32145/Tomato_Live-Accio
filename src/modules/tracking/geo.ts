export interface Point {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371;
const toRad = (deg: number) => (deg * Math.PI) / 180;

// Straight-line distance between two points on the Earth's surface.
export function haversineKm(a: Point, b: Point): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Roads are longer than straight lines. 1.3 is a rough city-traffic allowance.
export const ROAD_FACTOR = 1.3;
export const DEFAULT_SPEED_KMH = 20;
export const MIN_SPEED_KMH = 10;
export const MAX_SPEED_KMH = 40;

export function clampSpeed(kmh: number): number {
  return Math.min(MAX_SPEED_KMH, Math.max(MIN_SPEED_KMH, kmh));
}

// Exponential smoothing of the rider's speed from consecutive pings. A gap longer than
// two minutes says nothing about speed, so the previous estimate is kept.
export function nextSpeed(
  prev: number | null,
  from: (Point & { at: number }) | null,
  to: Point & { at: number },
): number {
  const base = prev ?? DEFAULT_SPEED_KMH;
  if (!from) return base;
  const hours = (to.at - from.at) / 3_600_000;
  if (hours <= 0 || hours > 2 / 60) return base;
  const observed = clampSpeed(haversineKm(from, to) / hours);
  return 0.3 * observed + 0.7 * base;
}

export interface Route {
  status: string;
  rlat?: number;
  rlng?: number;
  dlat: number;
  dlng: number;
}

// Seconds until the order's drop-off, from the rider's current position.
// Before pickup the rider goes to the restaurant first; after pickup, straight to the drop.
export function etaSeconds(rider: Point, route: Route, speedKmh: number): number | null {
  const speed = clampSpeed(speedKmh);
  const drop = { lat: route.dlat, lng: route.dlng };
  let km: number;
  if (route.status === "PICKED_UP") {
    km = haversineKm(rider, drop);
  } else if (route.status === "READY" && route.rlat !== undefined && route.rlng !== undefined) {
    const restaurant = { lat: route.rlat, lng: route.rlng };
    km = haversineKm(rider, restaurant) + haversineKm(restaurant, drop);
  } else {
    return null;
  }
  return Math.round(((km * ROAD_FACTOR) / speed) * 3600);
}
