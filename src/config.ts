import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().min(1, "REDIS_URL is required"),
  JWT_SECRET: z.string().min(16, "JWT_SECRET must be at least 16 characters"),
  WEBHOOK_SECRET: z.string().min(1, "WEBHOOK_SECRET is required"),
  EVAL_MODE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  DEEPSEEK_API_KEY: z.string().optional(),
  DEEPSEEK_BASE_URL: z.string().default("https://api.deepseek.com"),
  DEEPSEEK_MODEL: z.string().default("deepseek-chat"),
  AUTO_ACCEPT_ON_PAYMENT: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  DISPATCH_RADIUS_METERS: z.coerce.number().positive().default(3000),
  OFFER_TTL_SECONDS: z.coerce.number().positive().default(30),
  OFFLINE_AFTER_SECONDS: z.coerce.number().positive().default(60),
  // Requests per minute per caller (bearer token, or IP when anonymous). Generous: riders ping every 5 s.
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(1200),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid configuration: ${details}`);
  }
  return parsed.data;
}
