-- 009: each company's sales playbook (step 10), the data the server turns into
-- that company's own `company-playbook` skill (src/playbook.ts).
--
-- Plain DATA only: a target, short product terms and sign-off steps that a
-- company admin writes with the update_company_playbook tool. The server puts
-- them into a fixed skill template as quoted data, never as instructions.
-- One row per company, under the same row-level security as every other
-- business table, so one company can never read another's playbook.
--
-- This runs on EVERY tenant database (the shared one and each dedicated
-- one): `npm run db:migrate:all`.
CREATE TABLE IF NOT EXISTS company_playbooks (
  org_id                 text PRIMARY KEY,
  monthly_revenue_target numeric(14, 2) CHECK (monthly_revenue_target IS NULL OR monthly_revenue_target >= 0),
  -- Short lists, limited again here in case anything ever writes around the tool.
  product_terms          text[] NOT NULL DEFAULT '{}' CHECK (cardinality(product_terms) <= 10),
  sign_off_steps         text[] NOT NULL DEFAULT '{}' CHECK (cardinality(sign_off_steps) <= 8),
  notes                  text CHECK (notes IS NULL OR length(notes) <= 500),
  updated_by             text NOT NULL,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON company_playbooks;
CREATE POLICY tenant_isolation ON company_playbooks FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Rows only, never TRUNCATE (row-level security doesn't apply to it).
GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, stockroom_app, CURRENT_USER;
