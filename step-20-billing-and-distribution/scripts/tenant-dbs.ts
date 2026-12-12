// Step 07: every tenant database on a Neon branch, in one list.
//
// The shared tier uses the branch's default database, neondb. The enterprise
// tier's dedicated database, stockroom_enterprise, lives on the SAME branch
// (Neon lets a branch hold several databases), so it needs no extra Neon
// project and no extra connection string in .dev.vars: its URL is the same
// as neondb's with the database name swapped. A second enterprise customer
// would get its own database (or its own Neon project) and one more entry here.
export const SHARED_DB = "neondb";
export const ENTERPRISE_DB = "stockroom_enterprise";
export const TENANT_DATABASES = [SHARED_DB, ENTERPRISE_DB] as const;

// The same connection string, pointed at another database on the same branch.
export function withDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}
