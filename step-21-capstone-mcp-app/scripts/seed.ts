// Loads one of the two sample stockrooms (db/seed.ts) into a company:
//   npm run db:seed -- <company id> <a|b>             the main branch (local dev)
//   npm run db:seed:staging -- <company id> <a|b>     the staging branch
//   npm run db:seed:prod -- <company id> <a|b>        the production branch
// a = Al-Noor Distributors (stationery, Karachi), b = Bright Books Retail.
//
// The company id is the organization id from D1 (it exists once someone has
// signed in and made the company). It runs as the owner role, in ONE
// transaction with the company set, so it writes rows for that company only.
import { withTenantTx } from "./pg-tx.ts";
import { SEED_SETS, seedCompany, type SeedSet } from "../db/seed.ts";

const varName = process.argv.includes("--prod") ? "PROD_DATABASE_URL" : process.argv.includes("--staging") ? "STAGING_DATABASE_URL" : "DATABASE_URL";
const url = process.env[varName];
const [orgId, set] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!url || url.includes("replace-with")) {
  console.error(`${varName} is missing. Put the Neon branch's owner connection string in .dev.vars.`);
  process.exit(1);
}
if (!orgId || !SEED_SETS.includes(set as SeedSet)) {
  console.error("Usage: npm run db:seed -- <company id> <a|b>");
  process.exit(1);
}
console.log(`Seeding sample stockroom ${set} into company ${orgId} on host: ${new URL(url).host}`);
const result = await withTenantTx(url, orgId, (tx) => seedCompany(tx, orgId, set as SeedSet));
console.log(`Done: ${result.suppliers} suppliers, ${result.products} products, ${result.purchaseOrders} purchase orders.`);
