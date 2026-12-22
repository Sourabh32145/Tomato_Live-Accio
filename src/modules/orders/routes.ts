import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { AppDeps } from "../../app.js";
import { authenticate, currentUser, requireRole } from "../../common/auth.js";
import { ORDER_STATUSES } from "./stateMachine.js";
import { createOrder, getOrderForActor, transitionOrder, toOrderJson } from "./service.js";
import { enqueueDispatch } from "../dispatch/context.js";
import { onStatusChange } from "../tracking/publisher.js";

const CreateOrderBody = z
  .object({
    restaurant_id: z.string().uuid(),
    items: z
      .array(
        z.object({
          name: z.string().min(1).max(120),
          price: z.number().nonnegative(),
          qty: z.number().int().positive().max(100),
        }),
      )
      .max(50)
      .optional(),
    total: z.number().nonnegative().optional(),
    drop_lat: z.number().min(-90).max(90),
    drop_lng: z.number().min(-180).max(180),
  })
  .refine((b) => (b.items && b.items.length > 0) || b.total !== undefined, {
    message: "Provide either items or total",
  });

const OrderSchema = z.object({
  id: z.string(),
  status: z.enum(ORDER_STATUSES),
  payment_status: z.enum(["PENDING", "PAID"]),
  total: z.number(),
  customer_id: z.string(),
  restaurant_id: z.string(),
  rider_id: z.string().nullable(),
  drop_lat: z.number(),
  drop_lng: z.number(),
  surge_multiplier: z.number(),
  delay_reason: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const OrderDetailSchema = OrderSchema.extend({
  events: z.array(
    z.object({
      type: z.string(),
      from_status: z.string().nullable(),
      to_status: z.string().nullable(),
      actor: z.string().nullable(),
      data: z.record(z.string(), z.unknown()),
      at: z.string(),
    }),
  ),
});

const IdParams = z.object({ id: z.string().uuid() });

export async function registerOrderRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const { db } = deps;

  api.post(
    "/orders",
    {
      preHandler: requireRole("customer"),
      schema: {
        tags: ["orders"],
        summary: "Place an order. Requires an Idempotency-Key header; a replayed key returns the original order.",
        security: [{ bearerAuth: [] }],
        headers: z.object({ "idempotency-key": z.string().min(1).max(255) }),
        body: CreateOrderBody,
        response: { 200: OrderSchema, 201: OrderSchema },
      },
    },
    async (request, reply) => {
      const user = currentUser(request);
      const { order, created } = await createOrder(
        db,
        user.sub,
        request.headers["idempotency-key"],
        request.body,
      );
      return reply.status(created ? 201 : 200).send(toOrderJson(order));
    },
  );

  api.get(
    "/orders/:id",
    {
      preHandler: authenticate,
      schema: {
        tags: ["orders"],
        summary: "Get an order with its timeline. Customers see their own, restaurants their own, riders their assigned orders.",
        security: [{ bearerAuth: [] }],
        params: IdParams,
        response: { 200: OrderDetailSchema },
      },
    },
    async (request) => {
      const user = currentUser(request);
      return getOrderForActor(db, request.params.id, { userId: user.sub, role: user.role });
    },
  );

  api.post(
    "/orders/:id/status",
    {
      preHandler: authenticate,
      schema: {
        tags: ["orders"],
        summary: "Move an order along the state machine (or cancel it). Illegal moves return 409.",
        security: [{ bearerAuth: [] }],
        params: IdParams,
        body: z.object({
          status: z.enum(["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
        }),
        response: { 200: OrderSchema },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const order = await transitionOrder(db, request.params.id, request.body.status, {
        userId: user.sub,
        role: user.role,
      });
      // A READY order goes to the dispatch queue; the HTTP request does not wait for matching.
      if (request.body.status === "READY" && deps.dispatch) {
        await enqueueDispatch(deps.dispatch.queue, order.id);
      }
      // Keeps the tracking cache current and tells live watchers about the change.
      if (deps.dispatch) {
        await onStatusChange(deps.dispatch, order.id, order.status).catch((err: unknown) =>
          request.log.warn({ err }, "tracking status update failed"),
        );
      }
      return toOrderJson(order);
    },
  );
}
