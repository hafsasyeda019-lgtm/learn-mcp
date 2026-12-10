// Creates this step's TWO Hyperdrive configs, both on the step-14 branch as
// the CONNECTOR role (stockroom_app), with query caching OFF:
//   learn-mcp-step-14             -> neondb               (shared tier)
//   learn-mcp-step-14-enterprise  -> stockroom_enterprise (enterprise tier)
// Run it with:  npm run hyperdrive:create
// It builds the connection strings from PROD_DATABASE_URL's host and
// APP_DB_PASSWORD in .dev.vars, so the password is never typed or shown.
// Put the two ids it prints into cloudflare.config.ts (HYPERDRIVE and
// HYPERDRIVE_ENTERPRISE). Step 12: run through cf instead of wrangler.
import { runCf } from "./cf.ts";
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
  ["learn-mcp-step-14", SHARED_DB],
  ["learn-mcp-step-14-enterprise", ENTERPRISE_DB],
] as const) {
  console.log(`\nCreating Hyperdrive ${name} for stockroom_app@${host}/${database} (caching off)...`);
  // The whole request as JSON, so caching can be switched off in the same call.
  const body = {
    name,
    origin: { scheme: "postgres", host, port: 5432, database, user: "stockroom_app", password },
    caching: { disabled: true },
  };
  const status = runCf(["hyperdrive", "create", "--body", JSON.stringify(body)]);
  if (status !== 0) process.exit(status);
}
