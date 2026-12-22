import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { authenticate, currentUser } from "../../common/auth.js";
import { errors } from "../../common/errors.js";
import type { DispatchContext } from "../dispatch/context.js";
import { getVisibleOrder, toOrderJson } from "../orders/service.js";
import { snapshot } from "./publisher.js";
import type { TrackingHub } from "./hub.js";
import { TRACK_PAGE } from "./page.js";

const Id = z.string().uuid();

// Live tracking over Server-Sent Events. Browsers' EventSource cannot set headers,
// so the token may also be passed as ?token=.
export async function registerTrackingRoutes(
  app: FastifyInstance,
  ctx: DispatchContext,
  hub: TrackingHub,
): Promise<void> {
  app.get(
    "/orders/:id/track",
    {
      preHandler: async (request) => {
        const query = request.query as { token?: string };
        if (query.token && !request.headers.authorization) {
          request.headers.authorization = `Bearer ${query.token}`;
        }
        await authenticate(request);
      },
    },
    async (request, reply) => {
      const parsed = Id.safeParse((request.params as { id: string }).id);
      if (!parsed.success) throw errors.validation(parsed.error.issues);
      const orderId = parsed.data;

      const user = currentUser(request);
      const order = await getVisibleOrder(ctx.db, orderId, { userId: user.sub, role: user.role });
      const restaurant = (
        await ctx.db.query<{ lat: number; lng: number }>("SELECT lat, lng FROM restaurants WHERE id = $1", [
          order.restaurant_id,
        ])
      ).rows[0];
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      const send = (event: string, data: unknown) => {
        raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      // Subscribe before taking the snapshot, and hold live messages until the snapshot is
      // written, so nothing published in between is lost and the snapshot always comes first.
      const buffered: { type: string }[] = [];
      let snapshotSent = false;
      const unwatch = await hub.watch(orderId, (message) => {
        const msg = JSON.parse(message) as { type: string };
        if (snapshotSent) send(msg.type, msg);
        else buffered.push(msg);
      });

      const live = await snapshot(ctx, orderId);
      send("snapshot", {
        type: "snapshot",
        order: toOrderJson(order),
        restaurant: restaurant ?? null,
        drop: { lat: order.drop_lat, lng: order.drop_lng },
        ...live,
      });
      snapshotSent = true;
      for (const msg of buffered.splice(0)) send(msg.type, msg);

      // Comment lines keep proxies from closing an idle stream.
      const heartbeat = setInterval(() => raw.write(": heartbeat\n\n"), 15_000);

      request.raw.on("close", () => {
        clearInterval(heartbeat);
        unwatch().catch(() => undefined);
      });
    },
  );
}

export async function registerTrackPage(app: FastifyInstance): Promise<void> {
  app.get("/track", { schema: { hide: true } }, async (_request, reply) => {
    reply.type("text/html; charset=utf-8").send(TRACK_PAGE);
  });
}
