-- 012: year-end sales reports built by a Cloudflare Workflow (step 13), under
-- the same row-level security as the sales tables.
--
-- reports   one row per run of the SalesReportWorkflow. start_sales_report
--           inserts it BEFORE it starts the Workflow, so the run always has
--           an owner (company + user) that the status and approval tools
--           can check, and the Workflow's steps update it as they go:
--
--   stage    where the run is, for get_report_status:
--            queued -> reading -> computing -> awaiting_approval ->
--            published, or refused (someone lost the right), expired (no
--            approval in time) or failed (a step ran out of retries).
--   report   the finished report (small JSON: totals, months, top products
--            and customers), written by the save-report step. The raw sales
--            rows never leave the sales tables.
--
-- Its key (org_id, run_id) is what makes the steps safe to retry: every step
-- writes with an UPDATE (or an upsert) keyed by the run, so running a step
-- twice leaves the same one row.
--
-- This runs on EVERY tenant database (the shared one and each dedicated
-- one): `npm run db:migrate:all`.
CREATE TABLE IF NOT EXISTS reports (
  org_id         text NOT NULL,
  run_id         uuid NOT NULL,
  user_id        text NOT NULL,
  year           integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  stage          text NOT NULL DEFAULT 'queued'
                 CHECK (stage IN ('queued', 'reading', 'computing', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  pages_read     integer NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  report         jsonb,
  approved_by    text,
  approved_at    timestamptz,
  published_at   timestamptz,
  outcome_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, run_id),
  -- A published report has its report and its approver.
  CHECK (stage <> 'published' OR (report IS NOT NULL AND approved_by IS NOT NULL))
);

-- "The caller's latest report" for get_report_status.
CREATE INDEX IF NOT EXISTS reports_by_user ON reports (org_id, user_id, created_at DESC);

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON reports;
CREATE POLICY tenant_isolation ON reports FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Rows only, never DELETE or TRUNCATE: a report's history stays.
GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_app;
REVOKE TRUNCATE ON reports FROM PUBLIC, stockroom_app, CURRENT_USER;
