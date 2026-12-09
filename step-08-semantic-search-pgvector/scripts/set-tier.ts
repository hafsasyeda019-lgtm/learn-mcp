// Puts a company on the enterprise tier (its own database) or back on the
// shared tier, in the DEPLOYED step 08 D1 database:
//   npm run tenant:enterprise -- <company id>
//   npm run tenant:shared -- <company id>
// Add --local to change the local wrangler dev database instead.
//
// Moving a company does NOT move its rows: seed or copy its data into the new
// database first (npm run db:seed:prod -- <company id> --enterprise).
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const tier = args.includes("--enterprise") ? "enterprise" : "shared";
const where = args.includes("--local") ? "--local" : "--remote";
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
console.log(`Setting company ${orgId} to the ${tier} tier (${where})...`);
// On Windows, npx runs through a shell, which would split the SQL at every
// space, so wrap it in double quotes there (the SQL itself has none).
const command = process.platform === "win32" ? `"${sql}"` : sql;
const result = spawnSync("npx", ["wrangler", "d1", "execute", "learn-mcp-step-08-auth", where, "--command", command], {
  stdio: "inherit",
  shell: process.platform === "win32",
});
process.exit(result.status ?? 1);
