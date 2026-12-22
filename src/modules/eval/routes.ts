import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { AppDeps } from "../../app.js";
import { withTx } from "../../db/pool.js";

const EvalBody = z.object({
  riders: z.number().int().min(0).max(1000),
  restaurants: z.number().int().min(0).max(1000),
  customers: z.number().int().min(0).max(1000),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

// Roughly 1 km of spread around the centre point, so simulated actors cluster realistically.
const SPREAD_DEG = 0.01;
const around = (centre: number) => centre + (Math.random() - 0.5) * 2 * SPREAD_DEG;
const evalEmail = () => `eval-${randomUUID()}@eval.invalid`;

// Test hook used by the automated tests and the simulator. Only mounted when EVAL_MODE=true.
export async function registerEvalRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const { db } = deps;

  api.post(
    "/eval/actors",
    {
      schema: {
        tags: ["eval"],
        summary: "Test hook (EVAL_MODE only): create riders, restaurants and customers near a point",
        body: EvalBody,
      },
    },
    async (request) => {
      const b = request.body;
      return withTx(db, async (c) => {
        const riders: { id: string; token: string; capacity: number }[] = [];
        for (let i = 0; i < b.riders; i++) {
          // Password hashing is skipped on purpose so creating 100 riders is instant.
          const user = await c.query<{ id: string }>(
            "INSERT INTO users (role, name, email, password_hash) VALUES ('rider', $1, $2, 'eval-no-login') RETURNING id",
            [`Eval rider ${i}`, evalEmail()],
          );
          const userId = user.rows[0]!.id;
          const rider = await c.query<{ id: string; capacity: number }>(
            "INSERT INTO riders (user_id, capacity) VALUES ($1, $2) RETURNING id, capacity",
            [userId, b.rider_capacity],
          );
          riders.push({
            id: rider.rows[0]!.id,
            token: app.jwt.sign({ sub: userId, role: "rider" }),
            capacity: rider.rows[0]!.capacity,
          });
        }

        const restaurants: { id: string; token: string }[] = [];
        for (let i = 0; i < b.restaurants; i++) {
          const user = await c.query<{ id: string }>(
            "INSERT INTO users (role, name, email, password_hash) VALUES ('restaurant', $1, $2, 'eval-no-login') RETURNING id",
            [`Eval restaurant ${i}`, evalEmail()],
          );
          const userId = user.rows[0]!.id;
          const restaurant = await c.query<{ id: string }>(
            "INSERT INTO restaurants (user_id, name, lat, lng) VALUES ($1, $2, $3, $4) RETURNING id",
            [userId, `Eval restaurant ${i}`, around(b.near.lat), around(b.near.lng)],
          );
          restaurants.push({
            id: restaurant.rows[0]!.id,
            token: app.jwt.sign({ sub: userId, role: "restaurant" }),
          });
        }

        const customers: { id: string; token: string }[] = [];
        for (let i = 0; i < b.customers; i++) {
          const user = await c.query<{ id: string }>(
            "INSERT INTO users (role, name, email, password_hash) VALUES ('customer', $1, $2, 'eval-no-login') RETURNING id",
            [`Eval customer ${i}`, evalEmail()],
          );
          const userId = user.rows[0]!.id;
          customers.push({ id: userId, token: app.jwt.sign({ sub: userId, role: "customer" }) });
        }

        return { riders, restaurants, customers };
      });
    },
  );
}
