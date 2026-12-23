// Creates the test admin account. The API cannot create admins, so this runs once against a database.
// Usage (with the database URL in the environment or .env):
//   npm run seed:admin
// Safe to run again: it does nothing if the admin already exists.
import bcrypt from "bcryptjs";
import { createPool } from "../src/db/pool.js";
import { loadConfig } from "../src/config.js";

const ADMIN_EMAIL = "admin@tomatolive.test";
const ADMIN_PASSWORD = "TomatoTest2026!";
const ADMIN_NAME = "Test Admin";

async function main() {
  const config = loadConfig();
  const db = createPool(config.DATABASE_URL);
  try {
    const hash = await bcrypt.hash(ADMIN_PASSWORD, 10);
    const result = await db.query(
      `INSERT INTO users (role, name, email, password_hash)
       SELECT 'admin', $1, $2, $3
       WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = $2)`,
      [ADMIN_NAME, ADMIN_EMAIL, hash],
    );
    console.log(result.rowCount ? `Created admin ${ADMIN_EMAIL}` : `Admin ${ADMIN_EMAIL} already exists`);
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
