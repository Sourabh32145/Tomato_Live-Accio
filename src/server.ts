import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { migrate } from "./db/migrate.js";
import { buildApp } from "./app.js";
import { DISPATCH_QUEUE, type DispatchContext, type DispatchJob } from "./modules/dispatch/context.js";
import { startDispatchRuntime } from "./modules/dispatch/runtime.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createPool(config.DATABASE_URL);

  // Apply schema on boot so a fresh Neon database is ready with no manual step.
  const applied = await migrate(config.DATABASE_URL);
  if (applied.length) console.log(`migrations applied: ${applied.join(", ")}`);

  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
  const queue = new Queue<DispatchJob>(DISPATCH_QUEUE, { connection: redis });
  const dispatch: DispatchContext = { db, redis, queue, config };

  const app = await buildApp({ config, db, dispatch });
  const runtime = startDispatchRuntime(dispatch);

  const shutdown = async () => {
    await runtime.close();
    await queue.close();
    await app.close();
    redis.disconnect();
    await db.end();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await app.listen({ port: config.PORT, host: "0.0.0.0" });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
