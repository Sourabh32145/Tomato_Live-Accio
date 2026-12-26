import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { authenticate, currentUser, requireRole } from "../../common/auth.js";
import type { DispatchContext } from "../dispatch/context.js";
import { pingRider } from "./locationStore.js";
import { acceptOffer, listLiveOffers, ownsRider } from "./service.js";
import { onAssigned, onPing } from "../tracking/publisher.js";

const RiderParams = z.object({ id: z.string().uuid() });
const OfferParams = z.object({ id: z.string().uuid(), offerId: z.string().uuid() });

export async function registerRiderRoutes(app: FastifyInstance, ctx: DispatchContext): Promise<void> {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.post(
    "/riders/:id/location",
    {
      preHandler: requireRole("rider"),
      schema: {
        tags: ["riders"],
        summary: "Send a location ping (every 5 seconds). Stored in Redis only.",
        security: [{ bearerAuth: [] }],
        params: RiderParams,
        // Accepts lat/lng or latitude/longitude.
        body: z
          .object({
            lat: z.number().min(-90).max(90).optional(),
            lng: z.number().min(-180).max(180).optional(),
            latitude: z.number().min(-90).max(90).optional(),
            longitude: z.number().min(-180).max(180).optional(),
          })
          .refine((b) => (b.lat ?? b.latitude) !== undefined && (b.lng ?? b.longitude) !== undefined, {
            message: "Provide lat and lng",
          })
          .transform((b) => ({ lat: (b.lat ?? b.latitude) as number, lng: (b.lng ?? b.longitude) as number })),
        response: { 200: z.object({ status: z.literal("ok") }) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      await ownsRider(ctx.db, { userId: user.sub, role: user.role }, request.params.id);
      await pingRider(ctx.redis, request.params.id, request.body.lat, request.body.lng);
      // Redis only: updates the rider's position and pushes ETAs to watchers of their live orders.
      await onPing(ctx, request.params.id, request.body.lat, request.body.lng, Date.now());
      return { status: "ok" as const };
    },
  );

  api.get(
    "/riders/:id/offers",
    {
      preHandler: authenticate,
      schema: {
        tags: ["riders"],
        summary: "List this rider's live offers",
        security: [{ bearerAuth: [] }],
        params: RiderParams,
        response: {
          200: z.object({
            offers: z.array(
              z.object({ offer_id: z.string(), order_id: z.string(), expires_at: z.string() }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const user = currentUser(request);
      return listLiveOffers(ctx.db, { userId: user.sub, role: user.role }, request.params.id);
    },
  );

  api.post(
    "/riders/:id/offers/:offerId/accept",
    {
      preHandler: requireRole("rider"),
      schema: {
        tags: ["riders"],
        summary: "Accept an offer within 30 seconds. Late accepts get 409 OFFER_EXPIRED.",
        security: [{ bearerAuth: [] }],
        params: OfferParams,
        response: {
          200: z.object({
            order_id: z.string(),
            rider_id: z.string(),
            offer_id: z.string(),
          }),
        },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const result = await acceptOffer(
        ctx.db,
        { userId: user.sub, role: user.role },
        request.params.id,
        request.params.offerId,
      );
      // The assignment is committed already; a failed cache update must not turn it into an error.
      await onAssigned(ctx, result.order_id, result.rider_id).catch((err: unknown) =>
        request.log.warn({ err }, "tracking cache update failed after accept"),
      );
      return result;
    },
  );
}
