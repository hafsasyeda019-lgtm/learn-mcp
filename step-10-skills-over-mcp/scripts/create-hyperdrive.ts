// Creates this step's TWO Hyperdrive configs, both on the step-10 branch as
// the CONNECTOR role (stockroom_app), with query caching OFF:
//   learn-mcp-step-10             -> neondb               (shared tier)
//   learn-mcp-step-10-enterprise  -> stockroom_enterprise (enterprise tier)
// Run it with:  npm run hyperdrive:create
// It builds the connection strings from PROD_DATABASE_URL's host and
// APP_DB_PASSWORD in .dev.vars, so the password is never typed or shown.
// Put the two ids it prints into wrangler.jsonc ("hyperdrive").
import { spawnSync } from "node:child_process";
import { ENTERPRISE_DB, SHARED_DB } from "./tenant-dbs.ts";

const prod = process.env.PROD_DATABASE_URL;
const password = process.env.APP_DB_PASSWORD;
if (!prod || !password || prod.includes("replace-with") || password.includes("replace-with")) {
  console.error("PROD_DATABASE_URL and APP_DB_PASSWORD must both be set in .dev.vars.");
  process.exit(1);
}
// Hyperdrive pools connections itself, so use Neon's DIRECT host (no "-pooler").
const host = new URL(prod).host.replace("-pooler", "");

for (const [name, database] of [
  ["learn-mcp-step-10", SHARED_DB],
  ["learn-mcp-step-10-enterprise", ENTERPRISE_DB],
] as const) {
  const connection = `postgresql://stockroom_app:${encodeURIComponent(password)}@${host}/${database}?sslmode=require`;
  console.log(`\nCreating Hyperdrive ${name} for stockroom_app@${host}/${database} (caching off)...`);
  const result = spawnSync("npx", ["wrangler", "hyperdrive", "create", name, "--connection-string", connection, "--caching-disabled"], {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
