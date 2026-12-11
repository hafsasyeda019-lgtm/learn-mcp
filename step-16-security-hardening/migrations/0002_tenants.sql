-- Step 07: the tenant directory. One row per company that is NOT on the
-- default shared tier. It lives in D1 beside the member table because the
-- server reads both in one query on every request (src/tenant.ts), before it
-- knows which business database to open. It holds routing data only, never
-- business data.
--
--   tier        'shared' (shared tables + row-level security) or
--               'enterprise' (its own Neon database)
--   db_binding  for 'enterprise': the name of the Worker's Hyperdrive binding
--               for that database, e.g. HYPERDRIVE_ENTERPRISE. The router
--               only accepts names on its allow list (src/db.ts).
CREATE TABLE tenant (
  org_id     TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  tier       TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  db_binding TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (tier = 'shared' OR db_binding IS NOT NULL)
);
