import { withTx } from "../../db/pool.js";
import { addEvent } from "../orders/events.js";
import { enqueueDispatch, type DispatchContext } from "./context.js";

// Runs when an offer's timer fires. Only a PENDING offer whose time really is up is expired,
// so a late accept and this timeout can never both succeed.
export async function expireOffer(ctx: DispatchContext, offerId: string): Promise<"expired" | "noop"> {
  const orderId = await withTx(ctx.db, async (c) => {
    const row = (
      await c.query<{ order_id: string }>(
        `UPDATE offers SET status = 'EXPIRED'
         WHERE id = $1 AND status = 'PENDING' AND expires_at <= now()
         RETURNING order_id`,
        [offerId],
      )
    ).rows[0];
    if (!row) return null;
    await addEvent(c, row.order_id, "OFFER_EXPIRED", null, null, "dispatch", { offer_id: offerId });
    return row.order_id;
  });
  if (!orderId) return "noop";
  // Move on to the next rider straight away.
  await enqueueDispatch(ctx.queue, orderId);
  return "expired";
}
