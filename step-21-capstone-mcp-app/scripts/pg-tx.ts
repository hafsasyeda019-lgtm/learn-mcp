// Step 08: one transaction with the company set, for scripts that run on your
// machine (Node), the same way forTenant() in src/db.ts does it in the Worker:
// BEGIN, set_config('app.tenant_id', $1, true), the work, COMMIT (or ROLLBACK).
// Scripts can't use src/db.ts itself, because it reads Hyperdrive bindings.
import pg from "pg";
import type { Tx } from "../src/db.ts";

export async function withTenantTx<T>(connectionString: string, orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString });
  client.on("error", (err) => console.error("Postgres connection error:", err.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const tx: Tx = { query: async (sql, params = []) => (await client.query(sql, params)).rows };
      const result = await fn(tx);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  } finally {
    await client.end();
  }
}
