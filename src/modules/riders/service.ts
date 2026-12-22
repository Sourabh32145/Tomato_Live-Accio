import { withTx, type Db } from "../../db/pool.js";
import { errors } from "../../common/errors.js";
import type { Role } from "../../common/auth.js";
import { addEvent } from "../orders/events.js";

export interface Actor {
  userId: string;
  role: Role;
}

// A rider may act only on their own rider row. Admins may act on any.
export async function ownsRider(db: Db, actor: Actor, riderId: string): Promise<boolean> {
  if (actor.role === "admin") {
    const exists = await db.query("SELECT 1 FROM riders WHERE id = $1", [riderId]);
    if (!exists.rowCount) throw errors.notFound("Rider");
    return true;
  }
  const row = (await db.query<{ user_id: string }>("SELECT user_id FROM riders WHERE id = $1", [riderId])).rows[0];
  if (!row) throw errors.notFound("Rider");
  if (row.user_id !== actor.userId) throw errors.forbidden();
  return true;
}

export async function listLiveOffers(db: Db, actor: Actor, riderId: string) {
  await ownsRider(db, actor, riderId);
  const rows = await db.query<{ id: string; order_id: string; expires_at: Date }>(
    `SELECT id, order_id, expires_at FROM offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()
     ORDER BY expires_at`,
    [riderId],
  );
  return {
    offers: rows.rows.map((r) => ({
      offer_id: r.id,
      order_id: r.order_id,
      expires_at: r.expires_at.toISOString(),
    })),
  };
}

// Accepts an offer. Each step is conditional and the whole thing is one transaction, so a
// rider can never end up with a missed assignment or with more orders than capacity.
export async function acceptOffer(db: Db, actor: Actor, riderId: string, offerId: string) {
  await ownsRider(db, actor, riderId);

  return withTx(db, async (c) => {
    // 1. Win the offer: must still be PENDING, for this rider, and before the deadline (DB clock).
    const won = (
      await c.query<{ order_id: string }>(
        `UPDATE offers SET status = 'ACCEPTED'
         WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > now()
         RETURNING order_id`,
        [offerId, riderId],
      )
    ).rows[0];

    if (!won) {
      const offer = (
        await c.query<{ status: string; expired: boolean }>(
          `SELECT status, expires_at <= now() AS expired FROM offers WHERE id = $1 AND rider_id = $2`,
          [offerId, riderId],
        )
      ).rows[0];
      if (!offer) throw errors.notFound("Offer");
      if (offer.status === "EXPIRED" || (offer.status === "PENDING" && offer.expired)) {
        throw errors.conflict("OFFER_EXPIRED", "This offer has expired");
      }
      throw errors.conflict("OFFER_NOT_AVAILABLE", "This offer is no longer available");
    }
    const orderId = won.order_id;

    // 2. Claim the order: only one rider can ever set rider_id on it.
    const claimed = await c.query(
      `UPDATE orders SET rider_id = $1, updated_at = now()
       WHERE id = $2 AND rider_id IS NULL AND status = 'READY'
       RETURNING id`,
      [riderId, orderId],
    );
    if (!claimed.rowCount) throw errors.conflict("ORDER_UNAVAILABLE", "This order is no longer waiting for a rider");

    // 3. Take a capacity slot: the CHECK constraint and this WHERE both refuse overload.
    const slot = await c.query(
      "UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1 AND active_orders < capacity RETURNING id",
      [riderId],
    );
    if (!slot.rowCount) throw errors.conflict("RIDER_AT_CAPACITY", "Rider is already carrying the maximum number of orders");

    // 4. Release the other offers for this order, which frees their reserved capacity.
    await c.query("UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING'", [orderId]);

    await addEvent(c, orderId, "ORDER_ASSIGNED", "READY", "READY", `rider:${actor.userId}`, { rider_id: riderId, offer_id: offerId });
    return { order_id: orderId, rider_id: riderId, offer_id: offerId };
  });
}
