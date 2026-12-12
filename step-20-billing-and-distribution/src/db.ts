// The ONE place the Worker opens a database connection or a transaction.
// Every tool goes through forTenant(); nothing else imports pg.
//
// Step 07 adds the TENANT ROUTER (tenantConnection below): the one place that
// turns a tenant context into a database. Shared-tier companies go to the
// shared Hyperdrive config (shared tables + row-level security); an
// enterprise company goes to its own Hyperdrive config and its own Neon
// database. Tools never know which one they got.
//
// Why a new Client for every call: a Worker must not keep connections (or any
// data) in memory between requests. That used to be slow (a fresh TLS
// handshake to Neon every time), but now the connection string comes from
// Hyperdrive, which keeps a pool of open connections near the Worker. Our
// "new Client" only talks to that nearby pool, so it is cheap.
//
// Why one company per TRANSACTION: Hyperdrive shares its pooled connections
// between requests. set_config('app.tenant_id', $1, true) (the `true` means
// "local to this transaction"), so the company is gone at COMMIT and the next
// request on the same connection starts with no company (and sees no rows).
// A plain SET would stay on the connection and leak into the next request
// (book lesson 19.9).
//
// Why parameters ($1, $2) and never string building: values are sent apart
// from the SQL text, so a name like O'Brien can't break or change a query.
import { Client, type QueryResultRow } from "pg";
import type { TenantContext } from "./tenant";
import { withSpan } from "./telemetry";

// The Hyperdrive bindings a dedicated tenant may name. The tenant table in D1
// stores a binding NAME; only names on this list are ever looked up, so a bad
// row can't point a company at some other binding.
export const DEDICATED_BINDINGS = ["HYPERDRIVE_ENTERPRISE"] as const;
type DedicatedBinding = (typeof DEDICATED_BINDINGS)[number];

// Which bindings the router reads. In the Worker this is `env`.
export type TenantDatabases = { HYPERDRIVE: Hyperdrive } & Partial<Record<DedicatedBinding, Hyperdrive>>;

// The tenant router. Fails closed: an enterprise company whose database isn't
// configured gets an error, never the shared database.
export function tenantConnection(dbs: TenantDatabases, tenant: Pick<TenantContext, "tier" | "dbBinding">): string {
  if (tenant.tier === "shared") return dbs.HYPERDRIVE.connectionString;
  const name = tenant.dbBinding;
  if (!name || !(DEDICATED_BINDINGS as readonly string[]).includes(name)) {
    throw new Error(`No dedicated database is configured for binding ${JSON.stringify(name)}.`);
  }
  const binding = dbs[name as DedicatedBinding];
  if (!binding) throw new Error(`The Worker has no ${name} binding.`);
  return binding.connectionString;
}

// What a tool's queries get: a way to run SQL inside the open transaction.
export interface Tx {
  query<Row extends QueryResultRow>(sql: string, params?: unknown[]): Promise<Row[]>;
}

async function withClient<T>(connectionString: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  // Without a listener, a dropped connection crashes the whole request. With
  // one, it is logged (the message only, never rows) and the query fails normally.
  client.on("error", (err) => console.error("Postgres connection error:", err.message));
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const txOf = (client: Client): Tx => ({
  query: async <Row extends QueryResultRow>(sql: string, params: unknown[] = []) => (await client.query<Row>(sql, params)).rows,
});

// Runs fn inside one transaction, on the company's own database (the router
// above), with the company set. All or nothing: if fn throws, everything it
// wrote is rolled back. The context comes from the verified token
// (tenant.ts), never from tool input. Row-level security stays on in a
// dedicated database too: a second guard costs nothing.
export async function forTenant<T>(dbs: TenantDatabases, tenant: TenantContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const orgId = tenant.orgId;
  if (!orgId) throw new Error("forTenant needs a company.");
  // Step 17: one span per transaction. Its time includes waiting for the
  // connection, which is where a sleeping Neon branch shows up.
  const attrs = { "db.system": "postgresql", "stockroom.tier": tenant.tier, "stockroom.org": orgId };
  return withSpan("db.transaction", attrs, () => withClient(tenantConnection(dbs, tenant), async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await fn(txOf(client));
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  }));
}

// Step 20: billing lives in the shared database, because a subscription
// belongs to the company's account rather than to its sales data. The plan
// checks still set the company, so company_plan has the same row-level
// security as every other table.
export async function forBilling<T>(dbs: Pick<TenantDatabases, "HYPERDRIVE">, orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!orgId) throw new Error("forBilling needs a company.");
  return withSpan("db.billing", { "db.system": "postgresql", "stockroom.org": orgId }, () =>
    withClient(dbs.HYPERDRIVE.connectionString, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const result = await fn(txOf(client));
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }),
  );
}

export interface StripeSessionMapping {
  orgId: string;
  plan: "pro" | "team";
}

// The webhook starts with a Stripe session ID, not a company. This one
// transaction may read exactly that session's row (the stripe_session_lookup
// policy), then sets the company for every later statement in the same
// transaction. Returns null when the session is unknown, which the route
// answers with 200 so Stripe does not retry it forever.
export async function withStripeSession<T>(
  dbs: Pick<TenantDatabases, "HYPERDRIVE">,
  sessionId: string,
  fn: (tx: Tx, mapping: StripeSessionMapping) => Promise<T>,
): Promise<T | null> {
  return withClient(dbs.HYPERDRIVE.connectionString, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.stripe_session_id', $1, true)", [sessionId]);
      const rows = await client.query<StripeSessionMapping>(
        "SELECT org_id AS \"orgId\", plan FROM stripe_checkout_session WHERE session_id = $1",
        [sessionId],
      );
      const mapping = rows.rows[0];
      if (!mapping) {
        await client.query("ROLLBACK");
        return null;
      }
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [mapping.orgId]);
      const result = await fn(txOf(client), mapping);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

// The same narrow lookup for subscription events, which name a customer
// instead of a checkout session.
export async function withStripeCustomer<T>(
  dbs: Pick<TenantDatabases, "HYPERDRIVE">,
  customerId: string,
  fn: (tx: Tx, orgId: string) => Promise<T>,
): Promise<T | null> {
  return withClient(dbs.HYPERDRIVE.connectionString, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.stripe_customer_id', $1, true)", [customerId]);
      const rows = await client.query<{ orgId: string }>(
        "SELECT org_id AS \"orgId\" FROM stripe_customer_company WHERE customer_id = $1",
        [customerId],
      );
      const orgId = rows.rows[0]?.orgId;
      if (!orgId) {
        await client.query("ROLLBACK");
        return null;
      }
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await fn(txOf(client), orgId);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

// TESTS ONLY: runs queries with NO company set, for the query check in
// test/query-check.test.ts, which connects as the owner role (it bypasses
// row-level security) to prove every query filters by org_id on its own.
// The Worker never calls this.
export async function unscopedForChecks<T>(connectionString: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withClient(connectionString, (client) => fn(txOf(client)));
}
