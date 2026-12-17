import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using our cf
// config, with a local D1 that starts empty for every test file.
//
// The inventory tools need real Postgres: a mock can't catch a wrong SQL
// statement or a missing policy. The tests use the main Neon branch of the
// stockroom-inventory project, never staging or production:
//   HYPERDRIVE    the binding the Worker uses, pointed at the CONNECTOR role
//                 (APP_DATABASE_URL), so tests obey row-level security exactly
//                 like production.
//   DATABASE_URL  the OWNER role, for test setup only (seeding companies).
function devVar(name: string): string {
  const file = path.join(import.meta.dirname, ".dev.vars");
  const vars = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
  const value = process.env[name] ?? vars[name];
  if (!value || value.includes("replace-with")) {
    throw new Error(`${name} is missing. Add the main branch's connection string to .dev.vars (see .dev.vars.example).`);
  }
  return value;
}

export default defineConfig(async () => {
  // The plugin builds the HYPERDRIVE binding from this variable, the same one
  // cf dev reads from .env. Set here, it only lives for the test run.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = devVar("APP_DATABASE_URL");
  // The Better Auth tables, applied to the local test D1 by test/apply-migrations.ts.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        // The Worker, its bindings, queues and Workflow come from cloudflare.config.ts.
        config: true,
        // Never reach Cloudflare from a test.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values: a throwaway secret and the local address.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0000",
            CONFIRM_STATE_KEY: "test-only-confirm-key-not-used-anywhere-else-0000",
            BETTER_AUTH_URL: "http://localhost:8787",
            DATABASE_URL: devVar("DATABASE_URL"),
          },
        },
      }),
    ],
    // Each Neon query is a round trip across the internet, so allow more time.
    test: { setupFiles: ["./test/apply-migrations.ts"], testTimeout: 60_000, hookTimeout: 60_000 },
  };
});
