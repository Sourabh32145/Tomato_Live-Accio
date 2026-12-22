import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { AppDeps } from "../../app.js";
import { authenticate, currentUser, requireRole } from "../../common/auth.js";
import { askSupport } from "./ask.js";
import { classifyDelay, DELAY_TEXT, DELAY_CATEGORIES, type TimelineEvent } from "./delays.js";

const AskBody = z.object({
  question: z.string().min(1).max(500),
  order_id: z.string().uuid().optional(),
});

const AskResponse = z.object({
  answer: z.string(),
  order_id: z.string().nullable(),
  status: z.string().nullable(),
  eta_seconds: z.number().nullable(),
  delay: z.enum(DELAY_CATEGORIES).nullable(),
  tools_used: z.array(z.string()),
  source: z.enum(["llm", "template"]),
});

export async function registerSupportRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const { db, config } = deps;

  api.post(
    "/support/ask",
    {
      preHandler: authenticate,
      schema: {
        tags: ["support"],
        summary: "Ask about an order in plain words. Answers come from real order data, never invented.",
        security: [{ bearerAuth: [] }],
        body: AskBody,
        response: { 200: AskResponse },
      },
    },
    async (request) => {
      const user = currentUser(request);
      return askSupport(
        { db, config, ctx: deps.dispatch ?? null },
        { userId: user.sub, role: user.role },
        { question: request.body.question, orderId: request.body.order_id },
      );
    },
  );

  api.get(
    "/admin/delays",
    {
      preHandler: requireRole("admin"),
      schema: {
        tags: ["admin"],
        summary: "Classify every open order's delay (rule-based, same answer every time).",
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            delays: z.array(
              z.object({
                order_id: z.string(),
                status: z.string(),
                category: z.enum(DELAY_CATEGORIES),
                explanation: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async () => {
      const orders = (
        await db.query<{ id: string; status: string; payment_status: string }>(
          `SELECT id, status, payment_status FROM orders
           WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY updated_at DESC LIMIT 200`,
        )
      ).rows;
      const ids = orders.map((o) => o.id);
      const eventRows = ids.length
        ? (
            await db.query<TimelineEvent & { order_id: string }>(
              "SELECT order_id, type, at FROM order_events WHERE order_id = ANY($1) ORDER BY at, id",
              [ids],
            )
          ).rows
        : [];

      const byOrder = new Map<string, TimelineEvent[]>();
      for (const e of eventRows) {
        const list = byOrder.get(e.order_id) ?? [];
        list.push({ type: e.type, at: e.at });
        byOrder.set(e.order_id, list);
      }

      const now = new Date();
      return {
        delays: orders.map((o) => {
          const category = classifyDelay({
            status: o.status,
            payment_status: o.payment_status,
            events: byOrder.get(o.id) ?? [],
            now,
          });
          return { order_id: o.id, status: o.status, category, explanation: DELAY_TEXT[category] };
        }),
      };
    },
  );
}
