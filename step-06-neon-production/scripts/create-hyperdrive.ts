// Creates this step's Hyperdrive config, pointing at the step-06 branch as the
// CONNECTOR role (stockroom_app), with query caching OFF:
//   npm run hyperdrive:create
// It builds the connection string from PROD_DATABASE_URL's host and
// APP_DB_PASSWORD in .dev.vars, so the password is never typed or shown.
// Put the id it prints into wrangler.jsonc ("hyperdrive" > "id").
import { spawnSync } from "node:child_process";

const prod = process.env.PROD_DATABASE_URL;
const password = process.env.APP_DB_PASSWORD;
if (!prod || !password || prod.includes("replace-with") || password.includes("replace-with")) {
  console.error("PROD_DATABASE_URL and APP_DB_PASSWORD must both be set in .dev.vars.");
  process.exit(1);
}
// Hyperdrive pools connections itself, so use Neon's DIRECT host (no "-pooler").
const host = new URL(prod).host.replace("-pooler", "");
const connection = `postgresql://stockroom_app:${encodeURIComponent(password)}@${host}/neondb?sslmode=require`;
console.log(`Creating Hyperdrive learn-mcp-step-06 for stockroom_app@${host} (caching off)...`);

const result = spawnSync(
  "npx",
  ["wrangler", "hyperdrive", "create", "learn-mcp-step-06", "--connection-string", connection, "--caching-disabled"],
  { stdio: "inherit", shell: process.platform === "win32" },
);
process.exit(result.status ?? 1);
