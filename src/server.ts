import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { migrate } from "./db/migrate.js";
import { buildApp } from "./app.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createPool(config.DATABASE_URL);

  // Apply schema on boot so a fresh Neon database is ready with no manual step.
  const applied = await migrate(config.DATABASE_URL);
  if (applied.length) console.log(`migrations applied: ${applied.join(", ")}`);

  const app = await buildApp({ config, db });
  const shutdown = async () => {
    await app.close();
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
