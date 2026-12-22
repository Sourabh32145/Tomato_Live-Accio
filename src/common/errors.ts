// One error format for every failure: { "error": { code, message, details } }

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details ?? null;
  }
}

export const errors = {
  badRequest: (message: string, details?: unknown) =>
    new AppError(400, "BAD_REQUEST", message, details),
  validation: (details: unknown) =>
    new AppError(400, "VALIDATION_ERROR", "Request validation failed", details),
  unauthorized: (message = "Authentication required") =>
    new AppError(401, "UNAUTHORIZED", message),
  invalidSignature: () => new AppError(401, "INVALID_SIGNATURE", "Invalid webhook signature"),
  forbidden: (message = "You do not have access to this resource") =>
    new AppError(403, "FORBIDDEN", message),
  notFound: (what = "Resource") => new AppError(404, "NOT_FOUND", `${what} not found`),
  conflict: (code: string, message: string, details?: unknown) =>
    new AppError(409, code, message, details),
  paymentRequired: () =>
    new AppError(409, "PAYMENT_REQUIRED", "Payment has not succeeded for this order"),
  rateLimited: () => new AppError(429, "RATE_LIMITED", "Too many requests"),
  internal: () => new AppError(500, "INTERNAL_ERROR", "Something went wrong"),
};
