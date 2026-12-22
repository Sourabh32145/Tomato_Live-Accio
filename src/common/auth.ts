import type { FastifyReply, FastifyRequest } from "fastify";
import { errors } from "./errors.js";

export type Role = "customer" | "restaurant" | "rider" | "admin";
export const ROLES: readonly Role[] = ["customer", "restaurant", "rider", "admin"];

export interface JwtPayload {
  sub: string;
  role: Role;
}

// Verifies the JWT (via @fastify/jwt) and exposes request.user as { sub, role }.
export async function authenticate(request: FastifyRequest): Promise<void> {
  try {
    await request.jwtVerify();
  } catch {
    throw errors.unauthorized();
  }
}

export function requireRole(...allowed: Role[]) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    await authenticate(request);
    const user = request.user as JwtPayload;
    if (!allowed.includes(user.role) && user.role !== "admin") {
      throw errors.forbidden();
    }
  };
}

export function currentUser(request: FastifyRequest): JwtPayload {
  return request.user as JwtPayload;
}
