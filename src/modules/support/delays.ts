// Rule-based delay classification. Deliberately not an LLM: ops needs the same answer every time.
// Rules are checked in order and the first match wins. Thresholds are the "expected" time in each stage.

export const DELAY_CATEGORIES = [
  "PAYMENT_PENDING",
  "RESTAURANT_ACCEPT_DELAY",
  "NO_RIDER_AVAILABLE",
  "OFFER_TIMEOUTS",
  "RESTAURANT_PREP_DELAY",
  "RIDER_PICKUP_DELAY",
  "RIDER_TRANSIT_DELAY",
  "ON_TIME",
] as const;
export type DelayCategory = (typeof DELAY_CATEGORIES)[number];

export const THRESHOLDS_MIN = {
  restaurantAccept: 10, // a paid order the restaurant has not accepted within this long is late
  restaurantPrep: 20, // ACCEPTED for longer than this is a prep delay
  riderPickup: 10, // READY with a rider for longer than this is a pickup delay
  riderTransit: 30, // PICKED_UP for longer than this is a transit delay
} as const;

export interface TimelineEvent {
  type: string;
  at: Date;
}

export interface DelayInput {
  status: string;
  payment_status: string;
  events: TimelineEvent[];
  now: Date;
}

// Time of the latest event with this type, or null if there is none.
function latest(events: TimelineEvent[], type: string): Date | null {
  let found: Date | null = null;
  for (const e of events) {
    if (e.type === type && (!found || e.at > found)) found = e.at;
  }
  return found;
}

function minutesSince(at: Date | null, now: Date): number {
  return at ? (now.getTime() - at.getTime()) / 60_000 : 0;
}

export function classifyDelay(input: DelayInput): DelayCategory {
  const { status, payment_status, events, now } = input;

  // Finished orders are not delayed.
  if (status === "DELIVERED" || status === "CANCELLED") return "ON_TIME";

  if (payment_status !== "PAID") return "PAYMENT_PENDING";

  if (status === "PLACED" && minutesSince(latest(events, "ORDER_PLACED"), now) > THRESHOLDS_MIN.restaurantAccept) {
    return "RESTAURANT_ACCEPT_DELAY";
  }

  const assigned = latest(events, "ORDER_ASSIGNED") !== null;

  if (!assigned && status === "READY") {
    if (latest(events, "NO_RIDER_AVAILABLE")) return "NO_RIDER_AVAILABLE";
    if (events.some((e) => e.type === "OFFER_EXPIRED")) return "OFFER_TIMEOUTS";
  }

  if (status === "ACCEPTED" && minutesSince(latest(events, "ORDER_ACCEPTED"), now) > THRESHOLDS_MIN.restaurantPrep) {
    return "RESTAURANT_PREP_DELAY";
  }
  if (status === "READY" && assigned && minutesSince(latest(events, "ORDER_ASSIGNED"), now) > THRESHOLDS_MIN.riderPickup) {
    return "RIDER_PICKUP_DELAY";
  }
  if (status === "PICKED_UP" && minutesSince(latest(events, "ORDER_PICKED_UP"), now) > THRESHOLDS_MIN.riderTransit) {
    return "RIDER_TRANSIT_DELAY";
  }
  return "ON_TIME";
}

export const DELAY_TEXT: Record<DelayCategory, string> = {
  PAYMENT_PENDING: "waiting for payment",
  RESTAURANT_ACCEPT_DELAY: "the restaurant has not accepted the order yet",
  NO_RIDER_AVAILABLE: "no rider was available nearby",
  OFFER_TIMEOUTS: "riders did not accept the offers in time",
  RESTAURANT_PREP_DELAY: "the restaurant is taking longer than expected to prepare the order",
  RIDER_PICKUP_DELAY: "the rider is taking longer than expected to pick up the order",
  RIDER_TRANSIT_DELAY: "the delivery is taking longer than expected",
  ON_TIME: "on track",
};
