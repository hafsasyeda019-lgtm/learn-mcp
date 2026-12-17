// Every tenant database on a Neon branch, in one list. Stockroom Inventory
// has only the shared tier (NOTES.md, "Left out"), so there is one: the
// branch's default database, neondb. An enterprise customer would add its
// own database here, and the migration script would run on it too.
export const SHARED_DB = "neondb";
export const TENANT_DATABASES = [SHARED_DB] as const;

// The same connection string, pointed at another database on the same branch.
export function withDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}
