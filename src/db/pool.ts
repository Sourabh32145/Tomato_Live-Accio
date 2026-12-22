import pg from "pg";

export type Db = pg.Pool;

export function createPool(connectionString: string): Db {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // Neon requires TLS; local Postgres usually does not. Honour sslmode in the URL.
  });
  pool.on("error", (err) => {
    console.error("postgres pool error", err.message);
  });
  return pool;
}

export type Queryable = Pick<pg.Pool, "query">;

// Runs fn inside BEGIN/COMMIT, rolling back on any thrown error.
export async function withTx<T>(db: Db, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
