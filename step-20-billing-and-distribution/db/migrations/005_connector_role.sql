-- 005: the connector role the Worker logs in as (through Hyperdrive).
--
-- Two roles, two jobs (least privilege):
--   neondb_owner   the owner. Runs these migrations and the seed script. It
--                  can change the schema and, on Neon, has BYPASSRLS. The
--                  Worker NEVER uses it.
--   stockroom_app  the connector. Can read and write business rows, nothing
--                  more: no CREATE, no ALTER, no DROP, no TRUNCATE, and
--                  NOBYPASSRLS, so row-level security (006) always applies.
--
-- Why in SQL and not the Neon console: a role made in the console or API joins
-- neon_superuser and gets BYPASSRLS, which skips every policy.
--
-- No password here (this file is committed). `npm run db:app-password` sets
-- it from APP_DB_PASSWORD in .dev.vars. Roles are copied when a Neon branch is
-- created, but each branch keeps its own, so run this on every branch.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    -- NOBYPASSRLS, NOSUPERUSER, NOCREATEDB and NOCREATEROLE are Postgres's
    -- defaults, and Neon's owner role may not name SUPERUSER at all, so only
    -- NOBYPASSRLS is written out. test/security.test.ts checks all four.
    CREATE ROLE stockroom_app LOGIN NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

-- Reach the tables, but never create anything in the schema.
GRANT USAGE ON SCHEMA public TO stockroom_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, stockroom_app;

-- Rows only. No TRUNCATE (row-level security doesn't apply to TRUNCATE), no
-- REFERENCES, no TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE ON categories, customers, products, orders, order_items TO stockroom_app;

-- compare_designs reads the old flat sheet, so the connector may read that one
-- staging table (it gets a policy in 006 too). The other staging tables stay
-- out of reach.
GRANT USAGE ON SCHEMA staging TO stockroom_app;
REVOKE CREATE ON SCHEMA staging FROM PUBLIC, stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;
