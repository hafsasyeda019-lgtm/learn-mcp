-- 013: sales reports as MCP TASKS (step 14).
--
-- Step 13's reports were year-end reports that wait for an admin's approval
-- and then publish. Step 14 adds a second kind, built by the same Workflow:
--
--   kind 'year_end'  start_sales_report (step 13): one calendar year, then
--                    approval, then published. Unchanged.
--   kind 'range'     generate_sales_report (step 14, an MCP task): any run of
--                    months (from_month to to_month), delivered to the person
--                    who asked. Nothing is published, so no approval. A range
--                    longer than 12 months first asks that person to confirm.
--
-- New stages, for the task's lifecycle:
--   awaiting_confirmation  the run waits for the starter's yes or no
--                          (the task's input_required status)
--   completed              a range report is ready (task: completed)
--   cancelled              stopped on purpose: cancelled with tasks/cancel,
--                          declined, not confirmed in time, or the starter
--                          was removed while it waited (task: cancelled)
--
-- New columns:
--   from_month, to_month  the first day of the first and last month covered
--   total_orders          counted when the run starts, so progress can say
--                         "300 of 450 orders" instead of jumping 0 to 100%
--   orders_read           how many of them have been read so far
--   confirmed_at          when the starter said yes to a long range
--
-- Everything here ADDS: no row or column is removed, and existing rows keep
-- their meaning (kind defaults to 'year_end'). Runs on every tenant database:
-- `npm run db:migrate:all`.
ALTER TABLE reports ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'year_end';
ALTER TABLE reports ADD COLUMN IF NOT EXISTS from_month date;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS to_month date;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS total_orders integer CHECK (total_orders >= 0);
ALTER TABLE reports ADD COLUMN IF NOT EXISTS orders_read integer NOT NULL DEFAULT 0 CHECK (orders_read >= 0);
ALTER TABLE reports ADD COLUMN IF NOT EXISTS confirmed_at timestamptz;

-- A range report has no single year.
ALTER TABLE reports ALTER COLUMN year DROP NOT NULL;

ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_kind_check;
ALTER TABLE reports ADD CONSTRAINT reports_kind_check CHECK (
  kind = 'year_end' AND year IS NOT NULL
  OR kind = 'range' AND from_month IS NOT NULL AND to_month IS NOT NULL AND from_month <= to_month
);

-- The stage list grows by three. (013 replaces 012's unnamed check, which
-- Postgres named reports_stage_check.)
ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_stage_check;
ALTER TABLE reports ADD CONSTRAINT reports_stage_check CHECK (stage IN (
  'queued', 'awaiting_confirmation', 'reading', 'computing', 'awaiting_approval',
  'completed', 'published', 'refused', 'expired', 'failed', 'cancelled'
));
