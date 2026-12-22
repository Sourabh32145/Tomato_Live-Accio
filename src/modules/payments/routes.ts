import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../../app.js";
import { AppError, errors } from "../../common/errors.js";
import { processWebhook } from "./service.js";
import { verifySignature } from "./signature.js";

const Envelope = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(100),
  data: z.record(z.string(), z.unknown()),
});

export async function registerPaymentRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const { db, config } = deps;

  // Plain route (no zod body schema): the signature is checked against the raw bytes
  // before anything else, so forged bodies get 401 whatever their shape.
  app.post("/payments/webhook", async (request) => {
    const header = request.headers["x-signature"];
    const check = verifySignature(
      config.WEBHOOK_SECRET,
      typeof header === "string" ? header : undefined,
      request.rawBody ?? "",
      Math.floor(Date.now() / 1000),
    );
    if (!check.ok) {
      if (check.reason === "stale") {
        throw new AppError(400, "STALE_TIMESTAMP", "Webhook timestamp is outside the 5 minute window");
      }
      throw errors.invalidSignature();
    }

    const parsed = Envelope.safeParse(request.body);
    if (!parsed.success) throw errors.validation(parsed.error.issues);
    return processWebhook(db, config, parsed.data);
  });
}
