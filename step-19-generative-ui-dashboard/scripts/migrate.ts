// Applies the numbered SQL files in db/migrations/ to EVERY tenant database on
// a Neon branch (the shared neondb and the enterprise stockroom_enterprise),
// in order, each file only once per database, as the OWNER role:
//   npm run db:migrate:neon      the dev (main) branch (DATABASE_URL)
//   npm run db:migrate:prod      the step-19 branch     (PROD_DATABASE_URL)
//   npm run db:migrate:all       both branches
//
// Step 07: the same migrations run on every tenant database, so the shared
// and dedicated databases never drift apart. A dedicated database that
// doesn't exist yet is created first (CREATE DATABASE, as the owner).
//
// How it remembers: a table schema_migrations in each database holds the name
// of every file that has run there. Each file runs inside a transaction
// together with its schema_migrations row, so a file that fails halfway
// leaves nothing behind and can be fixed and run again.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { SHARED_DB, TENANT_DATABASES, withDatabase } from "./tenant-dbs.ts";

// Step 18: --staging picks the step-19-staging branch (STAGING_DATABASE_URL).
const varName = process.argv.includes("--prod") ? "PROD_DATABASE_URL" : process.argv.includes("--staging") ? "STAGING_DATABASE_URL" : "DATABASE_URL";
const url = process.env[varName];
if (!url || url.includes("replace-with")) {
  console.error(`${varName} is missing. Put your Neon branch's owner connection string in .dev.vars.`);
  process.exit(1);
}

const dir = path.join(import.meta.dirname, "..", "db", "migrations");
// Only files like 001_something.sql, sorted so 001 runs before 002.
const files = (await readdir(dir)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();

async function withClient<T>(connectionString: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString });
  client.on("error", (err) => console.error("Neon connection error:", err.message));
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

// Create a dedicated database if it isn't there yet (CREATE DATABASE can't
// run inside a transaction or take parameters, so the name is a constant).
async function ensureDatabase(database: string): Promise<void> {
  if (database === SHARED_DB) return;
  await withClient(url!, async (client) => {
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if (!rowCount) {
      await client.query(`CREATE DATABASE ${client.escapeIdentifier(database)}`);
      console.log(`created database ${database}`);
    }
  });
}

async function migrate(database: string): Promise<boolean> {
  await ensureDatabase(database);
  const target = withDatabase(url!, database);
  // Show which branch and database we change, without printing the password.
  console.log(`\nMigrating ${database} on host: ${new URL(target).host}`);
  return withClient(target, async (client) => {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    let applied = 0;
    for (const file of files) {
      if (done.has(file)) {
        console.log(`skip   ${file} (already applied)`);
        continue;
      }
      const sql = await readFile(path.join(dir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        console.log(`apply  ${file}`);
        applied++;
      } catch (err) {
        await client.query("ROLLBACK");
        console.error(`FAILED ${file}: ${(err as Error).message}`);
        return false; // Later files may depend on this one, so stop here.
      }
    }
    console.log(`Done: ${applied} applied.`);
    return true;
  });
}

for (const database of TENANT_DATABASES) {
  if (!(await migrate(database))) {
    process.exitCode = 1;
    break;
  }
}
