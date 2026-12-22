import { createHmac, timingSafeEqual } from "node:crypto";

// Stripe-style header: "t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">"
export const TOLERANCE_SECONDS = 300;

export function parseSignatureHeader(header: string | undefined): { t: number; v1: string } | null {
  if (!header) return null;
  let t: number | undefined;
  let v1: string | undefined;
  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === "t" && t === undefined) t = Number(value);
    if (key === "v1" && v1 === undefined) v1 = value;
  }
  if (t === undefined || !Number.isSafeInteger(t) || !v1) return null;
  return { t, v1 };
}

export function computeSignature(secret: string, t: number, rawBody: string): string {
  return createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
}

export type SignatureCheck =
  | { ok: true }
  | { ok: false; reason: "missing" | "invalid" | "stale" };

export function verifySignature(
  secret: string,
  header: string | undefined,
  rawBody: string,
  nowSeconds: number,
  toleranceSeconds = TOLERANCE_SECONDS,
): SignatureCheck {
  const parsed = parseSignatureHeader(header);
  if (!parsed) return { ok: false, reason: "missing" };

  const expected = Buffer.from(computeSignature(secret, parsed.t, rawBody), "utf8");
  const given = Buffer.from(parsed.v1, "utf8");
  // Constant-time compare; the length check first because timingSafeEqual requires equal lengths.
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: "invalid" };
  }
  // Only check the clock after the signature is proven genuine.
  if (Math.abs(nowSeconds - parsed.t) > toleranceSeconds) return { ok: false, reason: "stale" };
  return { ok: true };
}
