// Tools the model may call. Each one reads real data through the same visibility checks as the
// normal endpoints, so the model can never see an order the caller could not see.
import type { Db } from "../../db/pool.js";
import type { DispatchContext } from "../dispatch/context.js";
import { getVisibleOrder, type Actor } from "../orders/service.js";
import { snapshot } from "../tracking/publisher.js";
import { classifyDelay, DELAY_TEXT, type TimelineEvent } from "./delays.js";

export interface ToolDeps {
  db: Db;
  ctx: DispatchContext | null; // null when Redis is not configured; live location tools then say so
}

// Tool names are part of the contract: keep them exactly as written.
export const TOOL_NAMES = [
  "get_order_status",
  "get_order_timeline",
  "get_rider_location_and_eta",
  "get_delay_analysis",
  "list_my_orders",
] as const;

const orderIdParam = {
  type: "object",
  properties: { order_id: { type: "string", description: "The order's UUID" } },
  required: ["order_id"],
} as const;

export const TOOL_DEFINITIONS = [
  {
    type: "function" as const,
    function: {
      name: "get_order_status",
      description: "Current status and payment status of one order, and whether a rider is assigned.",
      parameters: orderIdParam,
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_order_timeline",
      description: "The ordered list of events for one order, with timestamps.",
      parameters: orderIdParam,
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_rider_location_and_eta",
      description: "Last known rider position and the ETA in seconds, for one order.",
      parameters: orderIdParam,
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_delay_analysis",
      description: "Rule-based explanation of whether and why one order is delayed.",
      parameters: orderIdParam,
    },
  },
  {
    type: "function" as const,
    function: {
      name: "list_my_orders",
      description: "Up to 20 of the caller's most recent orders, with their statuses.",
      parameters: { type: "object", properties: {} },
    },
  },
];

async function timeline(db: Db, orderId: string): Promise<TimelineEvent[]> {
  const rows = await db.query<{ type: string; at: Date }>(
    "SELECT type, at FROM order_events WHERE order_id = $1 ORDER BY at, id",
    [orderId],
  );
  return rows.rows;
}

export async function runTool(
  name: string,
  args: Record<string, unknown>,
  deps: ToolDeps,
  actor: Actor,
): Promise<unknown> {
  if (name === "list_my_orders") return listMyOrders(deps.db, actor);

  const orderId = typeof args.order_id === "string" ? args.order_id : "";
  if (!orderId) return { error: "order_id is required" };
  // Throws 404 if the caller may not see the order; the caller turns that into a plain message.
  const order = await getVisibleOrder(deps.db, orderId, actor);

  switch (name) {
    case "get_order_status":
      return {
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        rider_assigned: order.rider_id !== null,
      };
    case "get_order_timeline":
      return { order_id: order.id, events: await timeline(deps.db, order.id) };
    case "get_rider_location_and_eta": {
      if (!deps.ctx) return { error: "live location is not available on this server" };
      const live = await snapshot(deps.ctx, order.id);
      return { order_id: order.id, ...live };
    }
    case "get_delay_analysis": {
      const category = classifyDelay({
        status: order.status,
        payment_status: order.payment_status,
        events: await timeline(deps.db, order.id),
        now: new Date(),
      });
      return { order_id: order.id, category, explanation: DELAY_TEXT[category] };
    }
    default:
      return { error: `unknown tool ${name}` };
  }
}

// Customers see their orders, restaurants their restaurant's orders, riders their assignments, admins all.
async function listMyOrders(db: Db, actor: Actor) {
  const scope: Record<Actor["role"], { sql: string; params: unknown[] }> = {
    customer: { sql: "customer_id = $1", params: [actor.userId] },
    restaurant: {
      sql: "restaurant_id IN (SELECT id FROM restaurants WHERE user_id = $1)",
      params: [actor.userId],
    },
    rider: { sql: "rider_id IN (SELECT id FROM riders WHERE user_id = $1)", params: [actor.userId] },
    admin: { sql: "TRUE", params: [] },
  };
  const s = scope[actor.role];
  const rows = await db.query<{ id: string; status: string; payment_status: string; updated_at: Date }>(
    `SELECT id, status, payment_status, updated_at FROM orders WHERE ${s.sql} ORDER BY updated_at DESC LIMIT 20`,
    s.params,
  );
  return { orders: rows.rows };
}
