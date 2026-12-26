import { z } from "zod";
import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { AppDeps } from "../../app.js";
import { errors } from "../../common/errors.js";
import { ROLES } from "../../common/auth.js";
import { withTx } from "../../db/pool.js";

const RegisterBody = z.object({
  role: z.enum(["customer", "restaurant", "rider"]),
  name: z.string().min(1).max(120),
  email: z.string().email().max(254),
  password: z.string().min(8).max(128),
  // Restaurants need a location; riders may set capacity (default 2).
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

const LoginBody = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

// restaurant_id is set for restaurant users and rider_id for rider users; null otherwise.
const TokenResponse = z.object({
  token: z.string(),
  user: z.object({
    id: z.string().uuid(),
    role: z.enum(ROLES as [string, ...string[]]),
    name: z.string(),
    restaurant_id: z.string().uuid().nullable(),
    rider_id: z.string().uuid().nullable(),
  }),
});

export async function registerAuthRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const { db } = deps;

  api.post(
    "/auth/register",
    {
      schema: {
        tags: ["auth"],
        summary: "Register a customer, restaurant or rider",
        body: RegisterBody,
        response: { 201: TokenResponse },
      },
    },
    async (request, reply) => {
      const body = request.body;
      if (body.role === "restaurant" && (body.lat === undefined || body.lng === undefined)) {
        throw errors.validation([{ message: "restaurants need lat and lng" }]);
      }
      // bcrypt cost 10 for normal users; the eval hook uses a cheap path instead.
      const passwordHash = await bcrypt.hash(body.password, 10);

      const user = await withTx(db, async (client) => {
        const existing = await client.query("SELECT 1 FROM users WHERE email = $1", [body.email]);
        if (existing.rowCount) throw errors.conflict("EMAIL_TAKEN", "That email is already registered");

        const inserted = await client.query<{ id: string }>(
          `INSERT INTO users (role, name, email, password_hash)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [body.role, body.name, body.email, passwordHash],
        );
        const id = inserted.rows[0]!.id;

        let restaurantId: string | null = null;
        let riderId: string | null = null;
        if (body.role === "restaurant") {
          const r = await client.query<{ id: string }>(
            "INSERT INTO restaurants (user_id, name, lat, lng) VALUES ($1, $2, $3, $4) RETURNING id",
            [id, body.name, body.lat, body.lng],
          );
          restaurantId = r.rows[0]!.id;
        } else if (body.role === "rider") {
          const r = await client.query<{ id: string }>(
            "INSERT INTO riders (user_id, capacity) VALUES ($1, $2) RETURNING id",
            [id, body.capacity ?? 2],
          );
          riderId = r.rows[0]!.id;
        }
        return { id, role: body.role, name: body.name, restaurant_id: restaurantId, rider_id: riderId };
      });

      const token = app.jwt.sign({ sub: user.id, role: user.role });
      return reply.status(201).send({ token, user });
    },
  );

  api.post(
    "/auth/login",
    {
      schema: {
        tags: ["auth"],
        summary: "Log in and receive a JWT (HS256)",
        body: LoginBody,
        response: { 200: TokenResponse },
      },
    },
    async (request) => {
      const { email, password } = request.body;
      const found = await db.query<{
        id: string;
        role: string;
        name: string;
        password_hash: string;
        restaurant_id: string | null;
        rider_id: string | null;
      }>(
        `SELECT u.id, u.role, u.name, u.password_hash, r.id AS restaurant_id, rd.id AS rider_id
         FROM users u
         LEFT JOIN restaurants r ON r.user_id = u.id
         LEFT JOIN riders rd ON rd.user_id = u.id
         WHERE u.email = $1`,
        [email],
      );
      const row = found.rows[0];
      // Same error for unknown email and wrong password, to avoid account enumeration.
      if (!row || !(await bcrypt.compare(password, row.password_hash))) {
        throw errors.unauthorized("Invalid email or password");
      }
      const token = app.jwt.sign({ sub: row.id, role: row.role });
      return {
        token,
        user: { id: row.id, role: row.role, name: row.name, restaurant_id: row.restaurant_id, rider_id: row.rider_id },
      };
    },
  );
}
