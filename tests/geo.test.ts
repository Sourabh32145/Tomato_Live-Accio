import { describe, expect, it } from "vitest";
import {
  DEFAULT_SPEED_KMH,
  MAX_SPEED_KMH,
  MIN_SPEED_KMH,
  ROAD_FACTOR,
  clampSpeed,
  etaSeconds,
  haversineKm,
  nextSpeed,
} from "../src/modules/tracking/geo.js";

const A = { lat: 12.97, lng: 77.59 };
const B = { lat: 12.98, lng: 77.59 }; // about 1.11 km due north of A

describe("geo", () => {
  it("measures straight-line distance", () => {
    expect(haversineKm(A, A)).toBe(0);
    expect(haversineKm(A, B)).toBeCloseTo(1.112, 2);
  });

  it("clamps speeds to the 10 to 40 km/h band", () => {
    expect(clampSpeed(1)).toBe(MIN_SPEED_KMH);
    expect(clampSpeed(500)).toBe(MAX_SPEED_KMH);
    expect(clampSpeed(25)).toBe(25);
  });

  it("smooths speed from consecutive pings and ignores long gaps", () => {
    const t0 = 0;
    // 1.112 km in 60 s is about 66 km/h, clamped to 40 before smoothing.
    const fast = nextSpeed(null, { ...A, at: t0 }, { ...B, at: t0 + 60_000 });
    expect(fast).toBeCloseTo(0.3 * MAX_SPEED_KMH + 0.7 * DEFAULT_SPEED_KMH, 5);

    // A gap longer than two minutes keeps the previous estimate.
    expect(nextSpeed(31, { ...A, at: t0 }, { ...B, at: t0 + 3 * 60_000 })).toBe(31);
    // The first ping has nothing to compare with.
    expect(nextSpeed(null, null, { ...B, at: t0 })).toBe(DEFAULT_SPEED_KMH);
  });

  it("computes ETA to the restaurant first, then to the drop, before pickup", () => {
    const drop = { lat: 12.99, lng: 77.59 };
    const route = { status: "READY", rlat: B.lat, rlng: B.lng, dlat: drop.lat, dlng: drop.lng };
    const eta = etaSeconds(A, route, 20);
    const expectedKm = haversineKm(A, B) + haversineKm(B, drop);
    expect(eta).toBe(Math.round(((expectedKm * ROAD_FACTOR) / 20) * 3600));
  });

  it("computes ETA straight to the drop after pickup", () => {
    const route = { status: "PICKED_UP", rlat: B.lat, rlng: B.lng, dlat: B.lat, dlng: B.lng };
    const eta = etaSeconds(A, route, 20);
    expect(eta).toBe(Math.round(((haversineKm(A, B) * ROAD_FACTOR) / 20) * 3600));
  });

  it("returns no ETA for statuses with no delivery leg left", () => {
    const route = { status: "ACCEPTED", dlat: B.lat, dlng: B.lng };
    expect(etaSeconds(A, route, 20)).toBeNull();
  });

  it("uses the clamped speed for ETA", () => {
    const route = { status: "PICKED_UP", dlat: B.lat, dlng: B.lng };
    expect(etaSeconds(A, route, 1000)).toBe(etaSeconds(A, route, MAX_SPEED_KMH));
  });
});
