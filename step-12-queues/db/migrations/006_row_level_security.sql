-- 006: row-level security on every business table (book lessons 19.8 to 19.10).
--
-- A policy is a rule Postgres adds to EVERY query on the table:
--   USING       which existing rows you may see, update or delete
--   WITH CHECK  which rows you may write (insert, or change a row into)
-- Both say: the row's org_id must equal the company set for this transaction
-- by forTenant() in src/db.ts, set_config('app.tenant_id', $1, true).
--
-- current_setting('app.tenant_id', true): the `true` means "return NULL if
-- it isn't set" instead of an error. org_id = NULL is never true, so a query
-- with no company sees no rows and can write none: it FAILS CLOSED.
--
-- ENABLE turns the policies on. FORCE makes them apply to the table's owner
-- too, so no role can skip them by accident just by owning the table. (A role
-- with BYPASSRLS, like Neon's neondb_owner, still skips them; that is why the
-- Worker uses stockroom_app.) The policy is for ALL roles, not only the
-- connector, so it holds whichever role a future script connects as.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.categories', 'public.customers', 'public.products', 'public.orders', 'public.order_items', 'staging.flat_sales']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;

-- Gaps row-level security doesn't cover (lesson 19.10):
-- 1. TRUNCATE ignores policies and empties the table for every company. The
--    connector was never granted it; take it from the owner too, so a script
--    mistake can't wipe every company. (An owner could grant it back, on purpose.)
REVOKE TRUNCATE ON categories, customers, products, orders, order_items, staging.flat_sales FROM PUBLIC, stockroom_app, CURRENT_USER;
-- 2. SECURITY DEFINER functions run as their owner and so skip the caller's
--    policies; views that aren't security_invoker do the same; materialized
--    views have no policies at all. We have none of these, and new functions
--    must not be callable by everyone by default. test/security.test.ts checks
--    the connector can reach none of them.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
