// Used ONLY by Better Auth's CLI to write the D1 schema (see NOTES.md):
//   npx auth generate --config auth.cli.ts --output migrations/0001_better_auth.sql
// It never runs in the Worker. The CLI runs in Node, which can't open a D1
// binding, so it compares the plugins' tables against an empty in-memory
// SQLite database (same SQL dialect as D1). The address and secret are
// placeholders the CLI needs to build the config; nothing uses them.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { authOptions } from "./src/auth-options";

export const auth = betterAuth({
  ...authOptions({ baseURL: "http://localhost:8787", secret: "cli-placeholder-not-a-real-secret-000000" }),
  database: new DatabaseSync(":memory:"),
});
