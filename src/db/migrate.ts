import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.js";
import { createPool } from "./pool.js";

const here = dirname(fileURLToPath(import.meta.url));

// Applies every *.sql file in ./migrations in name order, once each.
export async function migrate(connectionString: string): Promise<string[]> {
  const pool = createPool(connectionString);
  const applied: string[] = [];
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const files = (await readdir(join(here, "migrations")))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const file of files) {
      const done = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
      if (done.rowCount) continue;
      const sql = await readFile(join(here, "migrations", file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        applied.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    client.release();
    await pool.end();
  }
  return applied;
}

// Run directly: `npm run migrate`
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadConfig();
  migrate(config.DATABASE_URL)
    .then((applied) => {
      console.log(applied.length ? `applied: ${applied.join(", ")}` : "schema up to date");
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
