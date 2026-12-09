// Before each test file: create the Better Auth tables in the local test D1.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
      // Tests only (vitest.config.ts): the OWNER connection string for the
      // step-07-dev branch. The Worker itself has no database URL at all.
      DATABASE_URL: string;
      // The same branch's dedicated enterprise database, owner role.
      ENTERPRISE_DATABASE_URL: string;
    }
  }
}

await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
