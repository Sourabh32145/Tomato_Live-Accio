import { describe, expect, it } from "vitest";
import { checkTransition } from "../src/modules/orders/stateMachine.js";

describe("order state machine", () => {
  it("allows the full happy path for the right roles", () => {
    expect(checkTransition("PLACED", "ACCEPTED", "restaurant").ok).toBe(true);
    expect(checkTransition("ACCEPTED", "READY", "restaurant").ok).toBe(true);
    expect(checkTransition("READY", "PICKED_UP", "rider").ok).toBe(true);
    expect(checkTransition("PICKED_UP", "DELIVERED", "rider").ok).toBe(true);
  });

  it("rejects skipped and backwards moves as ILLEGAL_TRANSITION", () => {
    const skip = checkTransition("PLACED", "DELIVERED", "admin");
    expect(skip.ok).toBe(false);
    if (!skip.ok) expect(skip.error.code).toBe("ILLEGAL_TRANSITION");

    const back = checkTransition("READY", "ACCEPTED", "admin");
    expect(back.ok).toBe(false);
    if (!back.ok) expect(back.error.code).toBe("ILLEGAL_TRANSITION");
  });

  it("gives the wrong role a FORBIDDEN, not an illegal transition", () => {
    const check = checkTransition("PLACED", "ACCEPTED", "customer");
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.error.code).toBe("FORBIDDEN");
  });

  it("lets the customer cancel only before the restaurant starts work", () => {
    expect(checkTransition("PLACED", "CANCELLED", "customer").ok).toBe(true);
    expect(checkTransition("ACCEPTED", "CANCELLED", "customer").ok).toBe(true);
    expect(checkTransition("READY", "CANCELLED", "customer").ok).toBe(false);
  });

  it("never allows cancelling after pickup, or leaving a terminal state", () => {
    expect(checkTransition("PICKED_UP", "CANCELLED", "admin").ok).toBe(false);
    expect(checkTransition("DELIVERED", "PLACED", "admin").ok).toBe(false);
    expect(checkTransition("CANCELLED", "ACCEPTED", "admin").ok).toBe(false);
  });
});
