import { describe, expect, it } from "vitest";
import { computeSignature, parseSignatureHeader, verifySignature } from "../src/modules/payments/signature.js";

const SECRET = "whsec_unit_test";
const BODY = '{"id":"evt_1","type":"payment.succeeded","data":{"amount":10}}';
const NOW = 1_800_000_000;

function header(t: number, body = BODY, secret = SECRET) {
  return `t=${t},v1=${computeSignature(secret, t, body)}`;
}

describe("webhook signature", () => {
  it("accepts a correctly signed, fresh payload", () => {
    expect(verifySignature(SECRET, header(NOW), BODY, NOW)).toEqual({ ok: true });
  });

  it("rejects a forged signature made with the wrong secret", () => {
    const result = verifySignature(SECRET, header(NOW, BODY, "attacker"), BODY, NOW);
    expect(result).toEqual({ ok: false, reason: "invalid" });
  });

  it("rejects a body that was altered after signing", () => {
    const tampered = BODY.replace('"amount":10', '"amount":9999');
    expect(verifySignature(SECRET, header(NOW), tampered, NOW)).toEqual({ ok: false, reason: "invalid" });
  });

  it("rejects a valid signature that is outside the 5 minute window (replay)", () => {
    const old = NOW - 301;
    expect(verifySignature(SECRET, header(old), BODY, NOW)).toEqual({ ok: false, reason: "stale" });
  });

  it("treats a missing or malformed header as missing", () => {
    expect(verifySignature(SECRET, undefined, BODY, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(verifySignature(SECRET, "garbage", BODY, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(parseSignatureHeader("t=abc,v1=ff")).toBeNull();
  });
});
