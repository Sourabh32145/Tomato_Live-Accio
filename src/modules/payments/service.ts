import { z } from "zod";
import { withTx, type Db } from "../../db/pool.js";
import { AppError, errors } from "../../common/errors.js";
import type { Config } from "../../config.js";
import { addEvent } from "../orders/events.js";
import type { OrderRow } from "../orders/service.js";

export const PaymentSucceededData = z.object({
  order_id: z.string().uuid(),
  amount: z.number().nonnegative(),
});

export interface WebhookEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

export interface WebhookOutcome {
  received: true;
  duplicate: boolean;
  ignored?: true;
}

// Processes one verified event exactly once: the event id is the dedupe key.
export async function processWebhook(
  db: Db,
  config: Pick<Config, "AUTO_ACCEPT_ON_PAYMENT">,
  event: WebhookEvent,
): Promise<WebhookOutcome> {
  if (event.type !== "payment.succeeded") {
    return withTx<WebhookOutcome>(db, async (c) => {
      const r = await c.query(
        "INSERT INTO payment_events (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id",
        [event.id, event.type],
      );
      return { received: true, duplicate: r.rowCount === 0, ignored: true };
    });
  }

  const parsed = PaymentSucceededData.safeParse(event.data);
  if (!parsed.success) throw errors.validation(parsed.error.issues);
  const { order_id, amount } = parsed.data;

  return withTx<WebhookOutcome>(db, async (c) => {
    const found = await c.query<OrderRow>("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [order_id]);
    const order = found.rows[0];
    if (!order) throw errors.notFound("Order");

    // Claim the event first. A replay hits the primary key and changes nothing.
    const claimed = await c.query(
      `INSERT INTO payment_events (id, type, order_id, amount) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [event.id, event.type, order_id, amount],
    );
    if (claimed.rowCount === 0) return { received: true, duplicate: true };

    // Throwing here rolls back the claim too, so the provider can retry a bad amount.
    if (amount < Number(order.total)) {
      throw new AppError(400, "AMOUNT_MISMATCH", "Payment amount is less than the order total");
    }
    if (order.payment_status === "PAID") return { received: true, duplicate: false };

    await c.query("UPDATE orders SET payment_status = 'PAID', updated_at = now() WHERE id = $1", [order_id]);
    await addEvent(c, order_id, "PAYMENT_SUCCEEDED", null, null, "payment_provider", {
      amount,
      event_id: event.id,
    });

    if (config.AUTO_ACCEPT_ON_PAYMENT && order.status === "PLACED") {
      await c.query(
        "UPDATE orders SET status = 'ACCEPTED', updated_at = now() WHERE id = $1 AND status = 'PLACED'",
        [order_id],
      );
      await addEvent(c, order_id, "ORDER_ACCEPTED", "PLACED", "ACCEPTED", "system:auto-accept");
    }
    return { received: true, duplicate: false };
  });
}
