// Sets the password of the connector role stockroom_app (created by migration
// 001) from APP_DB_PASSWORD in .dev.vars, as the owner role:
//   npm run db:app-password          the dev (main) branch (DATABASE_URL)
//   npm run db:app-password:staging  the staging branch     (STAGING_DATABASE_URL)
//   npm run db:app-password:prod     the production branch  (PROD_DATABASE_URL)
//
// The password lives only in .dev.vars and in Neon, never in a committed file.
// Generate one with:
//   node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
import pg from "pg";

const varName = process.argv.includes("--prod") ? "PROD_DATABASE_URL" : process.argv.includes("--staging") ? "STAGING_DATABASE_URL" : "DATABASE_URL";
const url = process.env[varName];
const password = process.env.APP_DB_PASSWORD;
if (!url || url.includes("replace-with")) {
  console.error(`${varName} is missing. Put your Neon branch's owner connection string in .dev.vars.`);
  process.exit(1);
}
if (!password || password.includes("replace-with") || password.length < 24) {
  console.error("APP_DB_PASSWORD is missing or shorter than 24 characters. Generate one (see the top of this file) and put it in .dev.vars.");
  process.exit(1);
}
console.log(`Setting stockroom_app's password on host: ${new URL(url).host}`);

const client = new pg.Client({ connectionString: url });
client.on("error", (err) => console.error("Neon connection error:", err.message));
await client.connect();
try {
  // ALTER ROLE can't take $1 parameters, so the value is quoted safely with
  // escapeLiteral instead. It is never printed.
  await client.query(`ALTER ROLE stockroom_app WITH PASSWORD ${client.escapeLiteral(password)}`);
  console.log("Done. The connector connection string is:");
  // Hyperdrive does its own pooling, so use the DIRECT host, without "-pooler".
  console.log(`  postgresql://stockroom_app:<APP_DB_PASSWORD>@${new URL(url).host.replace("-pooler", "")}/neondb?sslmode=require`);
} finally {
  await client.end();
}
