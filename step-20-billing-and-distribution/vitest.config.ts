import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { ENTERPRISE_DB, withDatabase } from "./scripts/tenant-dbs.ts";

// Runs the tests inside the real Workers runtime (workerd), using our cf
// config, with a local D1 that starts empty for every test file.
//
// The sales tools need real Postgres: a mock can't catch a wrong SQL
// statement or a missing policy. The tests use the dev (main) Neon branch:
//   HYPERDRIVE    the binding the Worker uses, pointed at the CONNECTOR role
//                 (APP_DATABASE_URL), so tests obey row-level security exactly
//                 like production.
//   DATABASE_URL  the OWNER role, for test setup (seeding companies) and the
//                 query check, which needs a role that bypasses the policies.
// Step 07 adds the enterprise tier's dedicated database (stockroom_enterprise
// on the same dev (main) branch), as HYPERDRIVE_ENTERPRISE (connector role)
// and ENTERPRISE_DATABASE_URL (owner, for seeding test companies).
// None of them ever points at the step-20 (production) branch.
function devVar(name: string): string {
  const file = path.join(import.meta.dirname, ".dev.vars");
  const vars = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
  const value = process.env[name] ?? vars[name];
  if (!value || value.includes("replace-with")) {
    throw new Error(`${name} is missing. Add the dev (main) branch's connection string to .dev.vars (see .dev.vars.example).`);
  }
  return value;
}

export default defineConfig(async () => {
  // The plugin builds the HYPERDRIVE binding from this variable, the same one
  // cf dev reads from .env. Set here, it only lives for the test run.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = devVar("APP_DATABASE_URL");
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = withDatabase(devVar("APP_DATABASE_URL"), ENTERPRISE_DB);
  // The Better Auth tables, applied to the local test D1 by test/apply-migrations.ts.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        // Step 12: the Worker, its bindings, queues and Durable Object come from
        // cloudflare.config.ts (the old wrangler.jsonc is gone).
        config: true,
        // Step 08: never reach Cloudflare from a test. The AI binding would
        // otherwise call Workers AI (network, a login, and cost); the Worker
        // uses the deterministic test embedder instead (EMBEDDER below).
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values: a throwaway secret and the local address.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0000",
            CONFIRM_STATE_KEY: "test-only-confirm-key-not-used-anywhere-else-0000",
            BETTER_AUTH_URL: "http://localhost:8787",
            // Step 20: throwaway Stripe values. test/billing.test.ts signs its
            // own webhooks and stubs every call to api.stripe.com.
            STRIPE_SECRET_KEY: "sk_test_not-a-real-key",
            STRIPE_WEBHOOK_SECRET: "whsec_test-only-not-a-real-secret",
            STRIPE_PRICE_PRO: "price_test_pro",
            STRIPE_PRICE_TEAM: "price_test_team",
            // Step 08: embeddings from the test embedder (src/embeddings.ts).
            EMBEDDER: "test",
            DATABASE_URL: devVar("DATABASE_URL"),
            ENTERPRISE_DATABASE_URL: withDatabase(devVar("DATABASE_URL"), ENTERPRISE_DB),
          },
        },
      }),
    ],
    // Each Neon query is a round trip across the internet, so allow more time.
    test: { setupFiles: ["./test/apply-migrations.ts"], testTimeout: 60_000, hookTimeout: 60_000 },
  };
});
