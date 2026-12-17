// Creates this environment's Hyperdrive config, as the CONNECTOR role
// (stockroom_app), with query caching OFF:
//   npm run hyperdrive:create           learn-mcp-step-21          -> the production branch (PROD_DATABASE_URL)
//   npm run hyperdrive:create:staging   learn-mcp-step-21-staging  -> the staging branch (STAGING_DATABASE_URL)
// It builds the connection string from the branch's host and APP_DB_PASSWORD
// in .dev.vars, so the password is never typed, shown or pasted into a chat.
// Put the id it prints into cloudflare.config.ts.
import { runCf } from "./cf.ts";
import { SHARED_DB } from "./tenant-dbs.ts";
import { PRODUCTION_WORKER, STAGING_WORKER } from "../src/worker-names.ts";

const staging = process.argv.includes("--staging");
const varName = staging ? "STAGING_DATABASE_URL" : "PROD_DATABASE_URL";
const name = staging ? STAGING_WORKER : PRODUCTION_WORKER;
const branch = process.env[varName];
const password = process.env.APP_DB_PASSWORD;
if (!branch || !password || branch.includes("replace-with") || password.includes("replace-with")) {
  console.error(`${varName} and APP_DB_PASSWORD must both be set in .dev.vars.`);
  process.exit(1);
}
// Hyperdrive pools connections itself, so use Neon's DIRECT host (no "-pooler").
const host = new URL(branch).host.replace("-pooler", "");
console.log(`Creating Hyperdrive ${name} for stockroom_app@${host}/${SHARED_DB} (caching off)...`);
const body = {
  name,
  origin: { scheme: "postgres", host, port: 5432, database: SHARED_DB, user: "stockroom_app", password },
  caching: { disabled: true },
};
process.exit(runCf(["hyperdrive", "create", "--body", JSON.stringify(body)]));
