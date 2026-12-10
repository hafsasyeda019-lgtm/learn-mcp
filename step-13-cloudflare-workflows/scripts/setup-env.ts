// Fills in the two CONNECTOR connection strings for local dev and tests, from
// DATABASE_URL's host and APP_DB_PASSWORD in .dev.vars, so you never paste a
// password by hand:
//   npm run setup:env
// It sets APP_DATABASE_URL in .dev.vars and writes .env (both git-ignored)
// with one line per Hyperdrive binding. Nothing is printed except the host.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ENTERPRISE_DB, SHARED_DB } from "./tenant-dbs.ts";

const owner = process.env.DATABASE_URL;
const password = process.env.APP_DB_PASSWORD;
if (!owner || !password || owner.includes("replace-with") || password.includes("replace-with")) {
  console.error("DATABASE_URL and APP_DB_PASSWORD must both be set in .dev.vars first.");
  process.exit(1);
}
// Direct host, no "-pooler" (Hyperdrive, and the local stand-in, pool themselves).
const host = new URL(owner).host.replace("-pooler", "");
const app = (db: string) => `postgresql://stockroom_app:${encodeURIComponent(password)}@${host}/${db}?sslmode=require`;

const root = path.join(import.meta.dirname, "..");
const devVars = path.join(root, ".dev.vars");
let text = existsSync(devVars) ? readFileSync(devVars, "utf8") : "";
const line = `APP_DATABASE_URL=${app(SHARED_DB)}`;
text = /^APP_DATABASE_URL=.*$/m.test(text) ? text.replace(/^APP_DATABASE_URL=.*$/m, line) : `${text.trimEnd()}\n${line}\n`;
writeFileSync(devVars, text);

writeFileSync(
  path.join(root, ".env"),
  `# Written by npm run setup:env. Never commit (git-ignored).\n` +
    `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=${app(SHARED_DB)}\n` +
    `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE=${app(ENTERPRISE_DB)}\n`,
);
console.log(`Done: APP_DATABASE_URL in .dev.vars and both lines in .env now point at stockroom_app@${host}.`);
