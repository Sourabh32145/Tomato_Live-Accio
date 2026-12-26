import Fastify, { type FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import fastifyJwt from "@fastify/jwt";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import {
  serializerCompiler,
  validatorCompiler,
  jsonSchemaTransform,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type { Config } from "./config.js";
import type { Db } from "./db/pool.js";
import { AppError, errors } from "./common/errors.js";
import { registerAuthRoutes } from "./modules/auth/routes.js";
import { registerOrderRoutes } from "./modules/orders/routes.js";
import { registerPaymentRoutes } from "./modules/payments/routes.js";
import { registerEvalRoutes } from "./modules/eval/routes.js";
import { registerSupportRoutes } from "./modules/support/routes.js";
import { registerRestaurantRoutes } from "./modules/restaurants/routes.js";
import { registerRiderRoutes } from "./modules/riders/routes.js";
import type { DispatchContext } from "./modules/dispatch/context.js";
import { TrackingHub } from "./modules/tracking/hub.js";
import { registerSurgeRoute } from "./modules/dispatch/surge.js";
import { registerTrackingRoutes, registerTrackPage } from "./modules/tracking/routes.js";

declare module "fastify" {
  interface FastifyRequest {
    // Exact bytes of a JSON body: the payment webhook signs these, so they must not be re-serialised.
    rawBody?: string;
  }
}

export interface AppDeps {
  config: Config;
  db: Db;
  // Present when Redis and the dispatch queue are available. Rider and dispatch routes need it.
  dispatch?: DispatchContext;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.config.NODE_ENV !== "test",
    bodyLimit: 256 * 1024,
    // Behind Render's proxy, the client address is in X-Forwarded-For. Without this, every
    // anonymous caller would share the proxy's address for rate limiting.
    trustProxy: true,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (request, body: string, done) => {
      request.rawBody = body;
      if (body === "") return done(null, undefined);
      try {
        done(null, JSON.parse(body));
      } catch {
        done(Object.assign(new Error("Malformed JSON body"), { statusCode: 400, code: "INVALID_JSON" }));
      }
    },
  );

  await app.register(fastifyJwt, { secret: deps.config.JWT_SECRET, sign: { algorithm: "HS256" } });

  // Per-caller limit. Counters live in Redis when it is configured, so every instance shares them.
  await app.register(fastifyRateLimit, {
    max: deps.config.RATE_LIMIT_PER_MINUTE,
    timeWindow: "1 minute",
    redis: deps.dispatch?.redis,
    keyGenerator: (request) => {
      const auth = request.headers.authorization;
      return auth ? `tok:${createHash("sha256").update(auth).digest("hex")}` : `ip:${request.ip}`;
    },
    errorResponseBuilder: () => ({ statusCode: 429, code: "RATE_LIMITED", message: "Too many requests, slow down" }),
  });

  await app.register(fastifySwagger, {
    openapi: {
      info: {
        title: "Tomato Live API",
        description: "Order dispatch and live tracking backend.",
        version: "1.0.0",
      },
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
        },
      },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(fastifySwaggerUi, { routePrefix: "/docs" });

  // One error format everywhere: { error: { code, message, details } }
  app.setErrorHandler((err, request, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({
        error: { code: err.code, message: err.message, details: err.details },
      });
    }
    const e = err as { validation?: unknown; statusCode?: number; code?: string; message: string };
    if (e.validation) {
      const mapped = errors.validation(e.validation);
      return reply.status(mapped.statusCode).send({
        error: { code: mapped.code, message: mapped.message, details: mapped.details },
      });
    }
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.status(e.statusCode).send({
        error: { code: e.code ?? "BAD_REQUEST", message: e.message, details: null },
      });
    }
    request.log.error(err);
    const internal = errors.internal();
    return reply.status(500).send({
      error: { code: internal.code, message: internal.message, details: null },
    });
  });

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      error: { code: "NOT_FOUND", message: `Route ${request.method} ${request.url} not found`, details: null },
    });
  });

  // Liveness only: deliberately does not touch Postgres so Neon can auto-suspend.
  app.get("/health", { schema: { hide: true } }, async () => ({ status: "ok" }));

  await registerTrackPage(app);

  // One shared Redis subscriber for all SSE streams; closed with the app.
  const hub = deps.dispatch ? new TrackingHub(deps.dispatch.redis) : null;
  if (hub) app.addHook("onClose", async () => hub.close());

  await app.register(async (api) => {
    await registerAuthRoutes(api, deps);
    await registerOrderRoutes(api, deps);
    await registerPaymentRoutes(api, deps);
    await registerSupportRoutes(api, deps);
    await registerRestaurantRoutes(api, deps);
    if (deps.config.EVAL_MODE) await registerEvalRoutes(api, deps);
    if (deps.dispatch && hub) {
      await registerRiderRoutes(api, deps.dispatch);
      await registerTrackingRoutes(api, deps.dispatch, hub);
      await registerSurgeRoute(api, deps.dispatch);
    }
  }, { prefix: "/api" });

  return app;
}
