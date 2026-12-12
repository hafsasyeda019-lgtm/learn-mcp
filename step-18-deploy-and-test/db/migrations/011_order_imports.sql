-- 011: bulk order imports (step 12), under the same row-level security as
-- the sales tables.
--
-- imports       one row per bulk_import_orders call: who started it, how many
--               rows the CSV had, and whether it was refused.
-- import_rows   one row per CSV row that has been PROCESSED: done (with the
--               order it became) or failed (with the reason). Its primary key
--               (org_id, import_id, row_number) is what makes the queue
--               consumer idempotent: a message delivered twice finds its rows
--               already here and writes nothing new. The order and its
--               import_rows row are written in the same transaction, so there
--               is never an order without its row, or the other way round.
--
-- Progress = count(import_rows) out of imports.total_rows. The import is
-- finished when every row is done or failed, or when it was refused.
--
-- This runs on EVERY tenant database (the shared one and each dedicated
-- one): `npm run db:migrate:all`.
CREATE TABLE IF NOT EXISTS imports (
  org_id         text NOT NULL,
  import_id      uuid NOT NULL,
  user_id        text NOT NULL,
  file_name      text,
  total_rows     integer NOT NULL CHECK (total_rows > 0),
  status         text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'refused')),
  refused_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS import_rows (
  org_id     text NOT NULL,
  import_id  uuid NOT NULL,
  row_number integer NOT NULL CHECK (row_number > 0),
  status     text NOT NULL CHECK (status IN ('done', 'failed')),
  order_ref  text,
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE,
  -- A done row names its order; a failed row says why.
  CHECK ((status = 'done' AND order_ref IS NOT NULL) OR (status = 'failed' AND reason IS NOT NULL))
);

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON imports;
CREATE POLICY tenant_isolation ON imports FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON import_rows;
CREATE POLICY tenant_isolation ON import_rows FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Rows only, never DELETE or TRUNCATE: an import's history stays.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC, stockroom_app, CURRENT_USER;
