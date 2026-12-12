// Copies the demo company's sales ("stockroom-demo") into YOUR company, so
// your signed-in account sees data in Claude and ChatGPT.
//
//   npm run db:seed -- <your company id>          the dev (main) branch
//   npm run db:seed:prod -- <your company id>     the step-18 branch
// Step 07: add --enterprise to seed the dedicated enterprise database
// (stockroom_enterprise) instead of the shared one, for a company on the
// enterprise tier (npm run tenant:enterprise).
//
// Your company id is the Better Auth organization id in step 08's D1 database
// (you get one when you first sign in to step 08). It runs as the owner role,
// which has BYPASSRLS on Neon, because it reads one company and writes
// another, which no single app.tenant_id could allow. Safe to run twice: rows
// already there are skipped, and it all runs in one transaction, so it copies
// everything or nothing. The SQL itself is in db/seed-steps.ts.
import pg from "pg";
import { DEMO_ORG, SEED_STEPS } from "../db/seed-steps.ts";
import { ENTERPRISE_DB, SHARED_DB, withDatabase } from "./tenant-dbs.ts";

const prod = process.argv.includes("--prod");
const database = process.argv.includes("--enterprise") ? ENTERPRISE_DB : SHARED_DB;
const orgId = process.argv.slice(2).find((a) => !a.startsWith("--"));
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || orgId === DEMO_ORG) {
  console.error("Usage: npm run db:seed -- <your company id>   (letters, digits, - and _ only)");
  process.exit(1);
}
// Step 18: --staging picks the step-18-staging branch (STAGING_DATABASE_URL).
const varName = prod ? "PROD_DATABASE_URL" : process.argv.includes("--staging") ? "STAGING_DATABASE_URL" : "DATABASE_URL";
const branchUrl = process.env[varName];
if (!branchUrl || branchUrl.includes("replace-with")) {
  console.error(`${varName} is missing. Put your Neon branch's owner connection string in .dev.vars.`);
  process.exit(1);
}
const url = withDatabase(branchUrl, database);
console.log(`Seeding company ${orgId} into ${database} on host: ${new URL(url).host}`);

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
