// Puts a company on the enterprise tier (its own database) or back on the
// shared tier, in the DEPLOYED D1 sign-in database:
//   npm run tenant:enterprise -- <company id>
//   npm run tenant:shared -- <company id>
// Add --local to change the local cf dev database instead, or --staging to
// change the staging one (step 18).
//
// Moving a company does NOT move its rows: seed or copy its data into the new
// database first (npm run db:seed:prod -- <company id> --enterprise).
import { authDbId, runCf } from "./cf.ts";

const args = process.argv.slice(2);
const tier = args.includes("--enterprise") ? "enterprise" : "shared";
const local = args.includes("--local");
const orgId = args.find((a) => !a.startsWith("--"));
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) {
  console.error("Usage: npm run tenant:enterprise -- <company id>   (letters, digits, - and _ only)");
  process.exit(1);
}
// orgId is checked above to hold only safe characters, so it can go in the SQL.
const sql =
  tier === "enterprise"
    ? `INSERT INTO tenant (org_id, tier, db_binding) VALUES ('${orgId}', 'enterprise', 'HYPERDRIVE_ENTERPRISE') ON CONFLICT (org_id) DO UPDATE SET tier = 'enterprise', db_binding = 'HYPERDRIVE_ENTERPRISE'`
    : `DELETE FROM tenant WHERE org_id = '${orgId}'`;
console.log(`Setting company ${orgId} to the ${tier} tier (${local ? "local" : "deployed"})...`);
process.exit(runCf(["d1", "query", authDbId(args.includes("--staging") ? "staging" : "production"), "--sql", sql, ...(local ? ["--local"] : [])]));
