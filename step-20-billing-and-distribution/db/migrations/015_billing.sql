-- 015: billing (step 20). The company's plan, and the small maps a Stripe
-- webhook needs before it knows which company an event is about.
--
-- These rows live in the SHARED database, because billing belongs to the
-- subscription, not to a tenant's data. Every row still carries org_id and
-- uses the same row-level security as the business tables.
--
-- The webhook is the one caller that does not start with a company. It has a
-- Stripe session ID or customer ID instead, so each map gets a second, narrow
-- SELECT policy that allows exactly the row with that ID. The webhook sets
-- app.stripe_session_id / app.stripe_customer_id for one transaction, reads
-- the one mapping row, then sets app.tenant_id before it changes the plan.

CREATE TABLE IF NOT EXISTS company_plan (
  org_id                  text PRIMARY KEY,
  plan                    text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'team')),
  stripe_customer_id      text,
  stripe_subscription_id  text,
  last_event_created_at   bigint,
  updated_at              timestamptz NOT NULL DEFAULT now()
);

-- A Stripe Checkout Session is created for one company and one plan. The
-- webhook uses the session's ID (never metadata, which a client can see) to
-- find out which company paid.
CREATE TABLE IF NOT EXISTS stripe_checkout_session (
  session_id  text PRIMARY KEY,
  org_id      text NOT NULL,
  plan        text NOT NULL CHECK (plan IN ('pro', 'team')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Subscription events carry a customer ID, not a session ID. This map lets
-- the webhook find the company for customer.subscription.updated/deleted.
CREATE TABLE IF NOT EXISTS stripe_customer_company (
  customer_id  text PRIMARY KEY,
  org_id       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- One row per Stripe event, so an event delivered twice changes nothing. It
-- is tenant-scoped like the rest, because it is written after the mapping
-- has told us the company.
CREATE TABLE IF NOT EXISTS stripe_event (
  event_id    text PRIMARY KEY,
  org_id      text NOT NULL,
  event_type  text NOT NULL,
  created_at  bigint NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stripe_checkout_session_org ON stripe_checkout_session (org_id);
CREATE INDEX IF NOT EXISTS stripe_customer_company_org ON stripe_customer_company (org_id);

ALTER TABLE company_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_plan FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON company_plan;
CREATE POLICY tenant_isolation ON company_plan FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE stripe_checkout_session ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_checkout_session FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON stripe_checkout_session;
CREATE POLICY tenant_isolation ON stripe_checkout_session FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
DROP POLICY IF EXISTS stripe_session_lookup ON stripe_checkout_session;
CREATE POLICY stripe_session_lookup ON stripe_checkout_session FOR SELECT
  USING (session_id = current_setting('app.stripe_session_id', true));

ALTER TABLE stripe_customer_company ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_customer_company FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON stripe_customer_company;
CREATE POLICY tenant_isolation ON stripe_customer_company FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
DROP POLICY IF EXISTS stripe_customer_lookup ON stripe_customer_company;
CREATE POLICY stripe_customer_lookup ON stripe_customer_company FOR SELECT
  USING (customer_id = current_setting('app.stripe_customer_id', true));

ALTER TABLE stripe_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_event FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON stripe_event;
CREATE POLICY tenant_isolation ON stripe_event FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector may read and write plans and mappings, but it may never
-- delete history or TRUNCATE a table (which ignores row-level security).
GRANT SELECT, INSERT, UPDATE ON company_plan TO stockroom_app;
GRANT SELECT, INSERT ON stripe_checkout_session TO stockroom_app;
GRANT SELECT, INSERT ON stripe_customer_company TO stockroom_app;
GRANT SELECT, INSERT ON stripe_event TO stockroom_app;
REVOKE DELETE, TRUNCATE ON company_plan, stripe_checkout_session, stripe_customer_company, stripe_event FROM PUBLIC, stockroom_app, CURRENT_USER;
