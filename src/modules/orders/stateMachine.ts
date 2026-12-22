import { errors, type AppError } from "../../common/errors.js";
import type { Role } from "../../common/auth.js";

export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "READY",
  "PICKED_UP",
  "DELIVERED",
  "CANCELLED",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

type Edge = `${OrderStatus}->${OrderStatus}`;

// Every legal move, and which roles may make it. Anything not listed is illegal.
const RULES: Partial<Record<Edge, readonly Role[]>> = {
  "PLACED->ACCEPTED": ["restaurant", "admin"],
  "ACCEPTED->READY": ["restaurant", "admin"],
  "READY->PICKED_UP": ["rider", "admin"],
  "PICKED_UP->DELIVERED": ["rider", "admin"],
  // Customer may cancel until the restaurant starts work; restaurant/admin until pickup.
  "PLACED->CANCELLED": ["customer", "restaurant", "admin"],
  "ACCEPTED->CANCELLED": ["customer", "restaurant", "admin"],
  "READY->CANCELLED": ["restaurant", "admin"],
};

export type TransitionCheck = { ok: true } | { ok: false; error: AppError };

export function checkTransition(from: OrderStatus, to: OrderStatus, role: Role): TransitionCheck {
  const allowed = RULES[`${from}->${to}`];
  if (!allowed) {
    return {
      ok: false,
      error: errors.conflict("ILLEGAL_TRANSITION", `An order cannot move from ${from} to ${to}`),
    };
  }
  if (!allowed.includes(role)) {
    return {
      ok: false,
      error: errors.forbidden(`A ${role} cannot move an order from ${from} to ${to}`),
    };
  }
  return { ok: true };
}
