import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using our wrangler
// config, with a local D1 that starts empty for every test file.
//
// The sales tools need real Postgres: a mock can't catch a wrong SQL
// statement. So the tests use their own Neon branch, "test", whose connection
// string is TEST_DATABASE_URL in .dev.vars. We put it in place of
// DATABASE_URL, so a test run can never touch the dev or step-05 branches.
function testDatabaseUrl(): string {
  const file = path.join(import.meta.dirname, ".dev.vars");
  const vars = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
  const url = process.env.TEST_DATABASE_URL ?? vars.TEST_DATABASE_URL;
  if (!url || url.includes("replace-with")) {
    throw new Error("TEST_DATABASE_URL is missing. Add your Neon test branch's connection string to .dev.vars.");
  }
  return url;
}

export default defineConfig(async () => {
  // The Better Auth tables, applied to the local test D1 by test/apply-migrations.ts.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values: a throwaway secret and the local address.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0000",
            BETTER_AUTH_URL: "http://localhost:8787",
            DATABASE_URL: testDatabaseUrl(),
          },
        },
      }),
    ],
    // Each Neon query is a round trip across the internet, so allow more time.
    test: { setupFiles: ["./test/apply-migrations.ts"], testTimeout: 60_000, hookTimeout: 60_000 },
  };
});
