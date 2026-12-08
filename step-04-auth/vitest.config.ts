import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using our wrangler
// config, with a local D1 and KV that start empty for every test file.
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
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
