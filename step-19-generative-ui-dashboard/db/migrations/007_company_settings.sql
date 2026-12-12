-- 007: per-company settings, under the same row-level security as the sales
-- tables. One row per company; a company with no row uses the defaults the
-- server returns (src/settings.ts). Cached in Workers KV under
-- org:<orgId>:settings, and the cache is cleared on every update.
--
-- This runs on EVERY tenant database (the shared one and each dedicated
-- one): `npm run db:migrate:all`.
CREATE TABLE IF NOT EXISTS company_settings (
  org_id            text PRIMARY KEY,
  currency          text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start smallint NOT NULL DEFAULT 7 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold   numeric(12, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON company_settings;
CREATE POLICY tenant_isolation ON company_settings FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Rows only, never TRUNCATE (row-level security doesn't apply to it).
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, stockroom_app, CURRENT_USER;
