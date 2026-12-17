-- 004: row-level security on EVERY business table (book lessons 19.8 to 19.10),
-- and the connector role's rights.
--
-- A policy is a rule Postgres adds to every query on the table:
--   USING       which existing rows you may see, update or delete
--   WITH CHECK  which rows you may write
-- Both say: the row's org_id must equal the company set for this transaction
-- by forTenant() in src/db.ts, set_config('app.tenant_id', $1, true).
-- current_setting(..., true) is NULL when no company is set, and
-- org_id = NULL is never true, so a query with no company sees no rows and
-- can write none: it FAILS CLOSED.
--
-- ENABLE turns the policies on; FORCE makes them apply to the table's owner
-- too. (Neon's neondb_owner has BYPASSRLS and still skips them: that is why
-- the Worker uses stockroom_app.)
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'suppliers', 'products', 'stock_movements', 'purchase_orders', 'purchase_order_lines',
    'purchase_order_history', 'company_settings', 'stock_imports', 'stock_import_rows'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    -- TRUNCATE ignores policies and would empty the table for every company:
    -- nobody gets it, the owner included (it could grant it back, on purpose).
    EXECUTE format('REVOKE TRUNCATE ON %I FROM PUBLIC, stockroom_app, CURRENT_USER', t);
  END LOOP;
END
$$;

-- Least privilege, table by table. History tables are append-only: no
-- UPDATE or DELETE, so what happened can't be rewritten.
GRANT SELECT, INSERT, UPDATE ON suppliers, products, purchase_orders, company_settings, stock_imports TO stockroom_app;
GRANT SELECT, INSERT ON stock_movements, purchase_order_lines, purchase_order_history, stock_import_rows TO stockroom_app;
GRANT SELECT ON stock_on_hand TO stockroom_app;
