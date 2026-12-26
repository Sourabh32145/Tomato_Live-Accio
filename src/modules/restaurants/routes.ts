import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { AppDeps } from "../../app.js";
import { authenticate } from "../../common/auth.js";

const RestaurantList = z.object({
  restaurants: z.array(
    z.object({
      id: z.string().uuid(),
      name: z.string(),
      lat: z.number(),
      lng: z.number(),
    }),
  ),
});

export async function registerRestaurantRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.get(
    "/restaurants",
    {
      preHandler: authenticate,
      schema: {
        tags: ["restaurants"],
        summary: "List restaurants, with the ids to use when placing an order",
        security: [{ bearerAuth: [] }],
        response: { 200: RestaurantList },
      },
    },
    async () => {
      const rows = await deps.db.query<{ id: string; name: string; lat: number; lng: number }>(
        "SELECT id, name, lat, lng FROM restaurants ORDER BY created_at, id LIMIT 200",
      );
      return { restaurants: rows.rows };
    },
  );
}
