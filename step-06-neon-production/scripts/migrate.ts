// Applies the numbered SQL files in db/migrations/ to Neon, in order, each one
// only once, as the OWNER role. Run it with:
//   npm run db:migrate:neon      the step-06-dev branch (DATABASE_URL)
//   npm run db:migrate:prod      the step-06 branch     (PROD_DATABASE_URL)
//
// How it remembers: a table schema_migrations holds the name of every file
// that has run. A file already in that table is skipped. Each file runs inside
// a transaction together with its schema_migrations row, so a file that fails
// halfway leaves nothing behind and can be fixed and run again.
//
// It reads the connection string from .dev.vars (Node's --env-file in
// package.json), so it changes whichever Neon branch that string points at.
// Check before running.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const varName = process.argv.includes("--prod") ? "PROD_DATABASE_URL" : "DATABASE_URL";
const url = process.env[varName];
if (!url || url.includes("replace-with")) {
  console.error(`${varName} is missing. Put your Neon branch's owner connection string in .dev.vars.`);
  process.exit(1);
}

// Show which branch's host we're about to change, without printing the password.
console.log(`Migrating database on host: ${new URL(url).host}`);

const dir = path.join(import.meta.dirname, "..", "db", "migrations");
// Only files like 001_something.sql, sorted so 001 runs before 002.
const files = (await readdir(dir)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();

const client = new pg.Client({ connectionString: url });
client.on("error", (err) => console.error("Neon connection error:", err.message));
await client.connect();
try {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name       text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const done = new Set(
    (await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name),
  );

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
      process.exitCode = 1;
      break; // Later files may depend on this one, so stop here.
    }
  }
  console.log(`Done: ${applied} applied, ${files.length - applied} not applied.`);
} finally {
  await client.end();
}
