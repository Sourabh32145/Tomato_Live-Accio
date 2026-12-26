import { describe, expect, it } from "vitest";
import { answerIsGrounded, templateAnswer } from "../src/modules/support/ask.js";
import { classifyDelay } from "../src/modules/support/delays.js";

const NOW = new Date("2026-12-23T10:00:00Z");
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

describe("delay classification (rules)", () => {
  it("marks unpaid orders as payment pending", () => {
    expect(classifyDelay({ status: "PLACED", payment_status: "PENDING", events: [], now: NOW })).toBe("PAYMENT_PENDING");
  });

  it("reports no rider when a dispatch attempt found none", () => {
    const events = [{ type: "NO_RIDER_AVAILABLE", at: minsAgo(2) }];
    expect(classifyDelay({ status: "READY", payment_status: "PAID", events, now: NOW })).toBe("NO_RIDER_AVAILABLE");
  });

  it("reports offer timeouts when offers expired without an assignment", () => {
    const events = [{ type: "OFFER_EXPIRED", at: minsAgo(1) }];
    expect(classifyDelay({ status: "READY", payment_status: "PAID", events, now: NOW })).toBe("OFFER_TIMEOUTS");
  });

  it("flags a restaurant that has held an order too long", () => {
    const events = [{ type: "ORDER_ACCEPTED", at: minsAgo(25) }];
    expect(classifyDelay({ status: "ACCEPTED", payment_status: "PAID", events, now: NOW })).toBe("RESTAURANT_PREP_DELAY");
  });

  it("flags a rider who is slow to pick up", () => {
    const events = [{ type: "ORDER_ASSIGNED", at: minsAgo(15) }];
    expect(classifyDelay({ status: "READY", payment_status: "PAID", events, now: NOW })).toBe("RIDER_PICKUP_DELAY");
  });

  it("flags a slow delivery after pickup", () => {
    const events = [
      { type: "ORDER_ASSIGNED", at: minsAgo(50) },
      { type: "ORDER_PICKED_UP", at: minsAgo(40) },
    ];
    expect(classifyDelay({ status: "PICKED_UP", payment_status: "PAID", events, now: NOW })).toBe("RIDER_TRANSIT_DELAY");
  });

  it("treats delivered and cancelled orders as not delayed", () => {
    expect(classifyDelay({ status: "DELIVERED", payment_status: "PAID", events: [], now: NOW })).toBe("ON_TIME");
    expect(classifyDelay({ status: "CANCELLED", payment_status: "PAID", events: [], now: NOW })).toBe("ON_TIME");
  });

  it("flags a paid order the restaurant has not accepted in time", () => {
    const events = [{ type: "ORDER_PLACED", at: minsAgo(15) }];
    expect(classifyDelay({ status: "PLACED", payment_status: "PAID", events, now: NOW })).toBe("RESTAURANT_ACCEPT_DELAY");
  });

  it("does not flag a recently placed paid order", () => {
    const events = [{ type: "ORDER_PLACED", at: minsAgo(2) }];
    expect(classifyDelay({ status: "PLACED", payment_status: "PAID", events, now: NOW })).toBe("ON_TIME");
  });

  it("is on time when every stage is within its threshold", () => {
    const events = [{ type: "ORDER_ACCEPTED", at: minsAgo(5) }];
    expect(classifyDelay({ status: "ACCEPTED", payment_status: "PAID", events, now: NOW })).toBe("ON_TIME");
  });
});

describe("answer grounding", () => {
  it("accepts an answer that names the real status", () => {
    expect(answerIsGrounded("Your order is READY and a rider is on the way.", "READY")).toBe(true);
  });

  it("rejects an answer that names a different status", () => {
    expect(answerIsGrounded("Your order was DELIVERED already.", "READY")).toBe(false);
  });

  it("accepts an answer with no status words", () => {
    expect(answerIsGrounded("Your order is being prepared.", "ACCEPTED")).toBe(true);
  });
});

describe("template answer", () => {
  it("answers from facts alone when the model is unavailable", () => {
    const text = templateAnswer({
      orderId: "abc",
      status: "PICKED_UP",
      paymentStatus: "PAID",
      riderAssigned: true,
      etaSeconds: 600,
      delay: "ON_TIME",
    });
    expect(text).toContain("picked up");
    expect(text).toContain("rider is assigned");
    expect(text).toContain("10 minutes");
  });

  it("asks for an order id when none was given", () => {
    expect(templateAnswer(null)).toContain("order id");
  });
});
