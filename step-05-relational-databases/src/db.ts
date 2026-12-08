// Step 05: the one place the Worker talks to Neon Postgres.
//
// Why a new Client for every call instead of one shared at module level:
// a Worker must not keep connections (or any data) in memory between requests,
// because the next request may reach a different copy of the Worker, and a
// socket opened in one request can't be used by another. Step 6 puts
// Hyperdrive in front of Neon, which pools connections for us, so opening one
// per request stays cheap.
//
// Why parameters ($1, $2) and never string building: values are sent apart
// from the SQL text, so a name like O'Brien can't break the query or change it.
import { Client, type QueryResultRow } from "pg";

export async function query<Row extends QueryResultRow>(
  connectionString: string,
  sql: string,
  params: unknown[] = [],
): Promise<Row[]> {
  const client = new Client({ connectionString });
  // Without a listener, a connection that drops mid-request is an
  // "unhandled error" that crashes the whole request. With one, it is logged
  // and the query below fails with a normal error we can report.
  client.on("error", (err) => console.error("Neon connection error:", err.message));
  await client.connect();
  try {
    const result = await client.query<Row>(sql, params);
    return result.rows;
  } finally {
    // Always close, even when the query fails, so no connection is left open.
    await client.end();
  }
}
