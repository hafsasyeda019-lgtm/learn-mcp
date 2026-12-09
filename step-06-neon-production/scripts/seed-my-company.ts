// Copies the demo company's sales ("stockroom-demo") into YOUR company, so
// your signed-in account sees data in Claude and ChatGPT.
//
//   npm run db:seed -- <your company id>          the step-06-dev branch
//   npm run db:seed:prod -- <your company id>     the step-06 branch
//
// Your company id is the Better Auth organization id in step 06's D1 database
// (you get one when you first sign in to step 06). It runs as the owner role,
// which has BYPASSRLS on Neon, because it reads one company and writes
// another, which no single app.tenant_id could allow. Safe to run twice: rows
// already there are skipped, and it all runs in one transaction, so it copies
// everything or nothing. The SQL itself is in db/seed-steps.ts.
import pg from "pg";
import { DEMO_ORG, SEED_STEPS } from "../db/seed-steps.ts";

const prod = process.argv.includes("--prod");
const orgId = process.argv.slice(2).find((a) => a !== "--prod");
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || orgId === DEMO_ORG) {
  console.error("Usage: npm run db:seed -- <your company id>   (letters, digits, - and _ only)");
  process.exit(1);
}
const varName = prod ? "PROD_DATABASE_URL" : "DATABASE_URL";
const url = process.env[varName];
if (!url || url.includes("replace-with")) {
  console.error(`${varName} is missing. Put your Neon branch's owner connection string in .dev.vars.`);
  process.exit(1);
}
console.log(`Seeding company ${orgId} on host: ${new URL(url).host}`);

const client = new pg.Client({ connectionString: url });
client.on("error", (err) => console.error("Neon connection error:", err.message));
await client.connect();
try {
  await client.query("BEGIN");
  for (const [table, sql] of SEED_STEPS) {
    const result = await client.query(sql, [orgId, DEMO_ORG]);
    console.log(`${table}: ${result.rowCount} rows copied`);
  }
  await client.query("COMMIT");
  console.log("Done.");
} catch (err) {
  await client.query("ROLLBACK");
  console.error(`Seed failed, nothing was changed: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
