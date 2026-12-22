import Fastify, { type FastifyInstance } from "fastify";
import fastifyJwt from "@fastify/jwt";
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

export interface AppDeps {
  config: Config;
  db: Db;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.config.NODE_ENV !== "test",
    bodyLimit: 256 * 1024,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(fastifyJwt, { secret: deps.config.JWT_SECRET, sign: { algorithm: "HS256" } });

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

  await app.register(async (api) => {
    await registerAuthRoutes(api, deps);
  }, { prefix: "/api" });

  return app;
}
