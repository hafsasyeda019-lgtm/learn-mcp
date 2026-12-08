// Step 05: copies the demo company's sales ("stockroom-demo") into YOUR
// company, so your signed-in account sees data in Claude and ChatGPT.
//
//   npm run db:seed -- <your company id>
//
// Your company id is the Better Auth organization id in step 05's D1 database
// (you get one when you first sign in to step 05). Safe to run twice: rows
// already there are skipped, and it all runs in one transaction, so it copies
// everything or nothing. The SQL itself is in db/seed-steps.ts.
import pg from "pg";
import { DEMO_ORG, SEED_STEPS } from "../db/seed-steps.ts";

const orgId = process.argv[2];
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || orgId === DEMO_ORG) {
  console.error("Usage: npm run db:seed -- <your company id>   (letters, digits, - and _ only)");
  process.exit(1);
}
const url = process.env.DATABASE_URL;
if (!url || url.includes("replace-with")) {
  console.error("DATABASE_URL is missing. Put your Neon branch's connection string in .dev.vars.");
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
