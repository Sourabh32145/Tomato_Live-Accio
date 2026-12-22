import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { withTx, type Db } from "../../db/pool.js";
import { errors } from "../../common/errors.js";
import type { Role } from "../../common/auth.js";
import { checkTransition, type OrderStatus } from "./stateMachine.js";
import { addEvent } from "./events.js";

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: "PENDING" | "PAID";
  total: string; // numeric comes back as a string from pg
  items: unknown;
  drop_lat: number;
  drop_lng: number;
  surge_multiplier: string;
  delay_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface Actor {
  userId: string;
  role: Role;
}

export interface CreateOrderInput {
  restaurant_id: string;
  items?: { name: string; price: number; qty: number }[];
  total?: number;
  drop_lat: number;
  drop_lng: number;
}

// Who the actor is in the business sense: which restaurant or rider row belongs to them.
interface ActorContext {
  restaurantId: string | null;
  riderId: string | null;
}

async function actorContext(c: PoolClient, actor: Actor): Promise<ActorContext> {
  if (actor.role === "restaurant") {
    const r = await c.query<{ id: string }>("SELECT id FROM restaurants WHERE user_id = $1", [actor.userId]);
    return { restaurantId: r.rows[0]?.id ?? null, riderId: null };
  }
  if (actor.role === "rider") {
    const r = await c.query<{ id: string }>("SELECT id FROM riders WHERE user_id = $1", [actor.userId]);
    return { restaurantId: null, riderId: r.rows[0]?.id ?? null };
  }
  return { restaurantId: null, riderId: null };
}

// Orders the actor is allowed to see or act on. Anything else looks like "not found".
function canSee(order: OrderRow, actor: Actor, ctx: ActorContext): boolean {
  switch (actor.role) {
    case "admin":
      return true;
    case "customer":
      return order.customer_id === actor.userId;
    case "restaurant":
      return ctx.restaurantId !== null && order.restaurant_id === ctx.restaurantId;
    case "rider":
      return ctx.riderId !== null && order.rider_id === ctx.riderId;
  }
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

// Deterministic JSON so the same body always hashes the same, regardless of key order.
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashBody(body: unknown): string {
  return createHash("sha256").update(stableStringify(body)).digest("hex");
}

async function loadOrder(c: PoolClient, id: string): Promise<OrderRow> {
  const r = await c.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [id]);
  const order = r.rows[0];
  if (!order) throw errors.notFound("Order");
  return order;
}

// Locks the row so two status changes on the same order run one after the other.
async function lockOrder(c: PoolClient, id: string): Promise<OrderRow> {
  const r = await c.query<OrderRow>("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [id]);
  const order = r.rows[0];
  if (!order) throw errors.notFound("Order");
  return order;
}

export async function createOrder(
  db: Db,
  customerId: string,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<{ order: OrderRow; created: boolean }> {
  const requestHash = hashBody(input);
  const total = input.items?.length
    ? roundMoney(input.items.reduce((sum, i) => sum + i.price * i.qty, 0))
    : input.total;
  if (total === undefined) {
    throw errors.validation([{ message: "Provide either items or total" }]);
  }

  return withTx(db, async (c) => {
    // The key row and the order row commit together, so a key can never point at nothing.
    const claimed = await c.query(
      `INSERT INTO idempotency_keys (customer_id, key, request_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (customer_id, key) DO NOTHING
       RETURNING key`,
      [customerId, idempotencyKey, requestHash],
    );

    if (claimed.rowCount === 0) {
      const existing = (
        await c.query<{ request_hash: string; order_id: string | null }>(
          "SELECT request_hash, order_id FROM idempotency_keys WHERE customer_id = $1 AND key = $2",
          [customerId, idempotencyKey],
        )
      ).rows[0];
      if (!existing) throw errors.conflict("IDEMPOTENCY_IN_PROGRESS", "Retry the request");
      if (existing.request_hash !== requestHash) {
        throw errors.conflict(
          "IDEMPOTENCY_KEY_REUSED",
          "This Idempotency-Key was already used with a different request body",
        );
      }
      if (!existing.order_id) {
        throw errors.conflict("IDEMPOTENCY_IN_PROGRESS", "The original request is still in progress");
      }
      return { order: await loadOrder(c, existing.order_id), created: false };
    }

    const restaurant = await c.query("SELECT id FROM restaurants WHERE id = $1", [input.restaurant_id]);
    if (!restaurant.rowCount) throw errors.notFound("Restaurant");

    const inserted = await c.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, items, drop_lat, drop_lng)
       VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4, $5, $6)
       RETURNING *`,
      [
        customerId,
        input.restaurant_id,
        total,
        JSON.stringify(input.items ?? []),
        input.drop_lat,
        input.drop_lng,
      ],
    );
    const order = inserted.rows[0]!;

    await c.query("UPDATE idempotency_keys SET order_id = $1 WHERE customer_id = $2 AND key = $3", [
      order.id,
      customerId,
      idempotencyKey,
    ]);
    await addEvent(c, order.id, "ORDER_PLACED", null, "PLACED", `customer:${customerId}`);
    return { order, created: true };
  });
}

export async function getOrderForActor(db: Db, orderId: string, actor: Actor) {
  return withTx(db, async (c) => {
    const order = await loadOrder(c, orderId);
    const ctx = await actorContext(c, actor);
    if (!canSee(order, actor, ctx)) throw errors.notFound("Order");

    const events = await c.query<{
      type: string;
      from_status: string | null;
      to_status: string | null;
      actor: string | null;
      data: Record<string, unknown>;
      at: Date;
    }>(
      `SELECT type, from_status, to_status, actor, data, at
       FROM order_events WHERE order_id = $1 ORDER BY id`,
      [orderId],
    );
    return {
      ...toOrderJson(order),
      events: events.rows.map((e) => ({
        type: e.type,
        from_status: e.from_status,
        to_status: e.to_status,
        actor: e.actor,
        data: e.data,
        at: e.at.toISOString(),
      })),
    };
  });
}

// The order, if the actor may see it. Anyone else gets 404, the same as for a missing order.
export async function getVisibleOrder(db: Db, orderId: string, actor: Actor): Promise<OrderRow> {
  return withTx(db, async (c) => {
    const order = await loadOrder(c, orderId);
    const ctx = await actorContext(c, actor);
    if (!canSee(order, actor, ctx)) throw errors.notFound("Order");
    return order;
  });
}

export async function transitionOrder(
  db: Db,
  orderId: string,
  to: OrderStatus,
  actor: Actor,
): Promise<OrderRow> {
  return withTx(db, async (c) => {
    const order = await lockOrder(c, orderId);
    const ctx = await actorContext(c, actor);
    if (!canSee(order, actor, ctx)) throw errors.notFound("Order");

    // Repeating the current status is a no-op, so retries are safe.
    if (order.status === to) return order;

    const check = checkTransition(order.status, to, actor.role);
    if (!check.ok) throw check.error;

    if (to === "ACCEPTED" && order.payment_status !== "PAID") {
      throw errors.paymentRequired();
    }

    // Conditional update: if the status moved underneath us, nothing is written.
    const updated = await c.query<OrderRow>(
      "UPDATE orders SET status = $1, updated_at = now() WHERE id = $2 AND status = $3 RETURNING *",
      [to, orderId, order.status],
    );
    const row = updated.rows[0];
    if (!row) throw errors.conflict("ILLEGAL_TRANSITION", "Order changed concurrently, retry");

    if (to === "CANCELLED") {
      // Live offers for a cancelled order are withdrawn, which frees the riders' reserved slots.
      await c.query("UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
    }
    // An assigned order that ends (cancelled, or delivered) frees the rider's capacity slot.
    // Without this a rider stays "full" after two deliveries and dispatch starves.
    if ((to === "CANCELLED" || to === "DELIVERED") && order.rider_id) {
      await c.query(
        "UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1 AND active_orders > 0",
        [order.rider_id],
      );
    }

    await addEvent(c, orderId, `ORDER_${to}`, order.status, to, `${actor.role}:${actor.userId}`);
    return row;
  });
}

export function toOrderJson(o: OrderRow) {
  return {
    id: o.id,
    status: o.status,
    payment_status: o.payment_status,
    total: Number(o.total),
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    drop_lat: o.drop_lat,
    drop_lng: o.drop_lng,
    surge_multiplier: Number(o.surge_multiplier),
    delay_reason: o.delay_reason,
    created_at: o.created_at.toISOString(),
    updated_at: o.updated_at.toISOString(),
  };
}
