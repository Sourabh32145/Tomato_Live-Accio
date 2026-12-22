import type { PoolClient } from "pg";

// Every state change writes one row here; the timeline is what tracking, AI support and delay rules read.
export async function addEvent(
  c: PoolClient,
  orderId: string,
  type: string,
  fromStatus: string | null,
  toStatus: string | null,
  actor: string,
  data: Record<string, unknown> = {},
): Promise<void> {
  await c.query(
    `INSERT INTO order_events (order_id, type, from_status, to_status, actor, data)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [orderId, type, fromStatus, toStatus, actor, JSON.stringify(data)],
  );
}
