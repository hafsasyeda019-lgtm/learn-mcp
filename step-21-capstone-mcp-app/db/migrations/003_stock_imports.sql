-- 003: bulk stock counts from a CSV file, through Cloudflare Queues (an extra).
--
-- stock_imports       one row per import_stock_count call: who started it,
--                     how many rows the CSV had, and whether it was refused.
-- stock_import_rows   one row per CSV row that has been PROCESSED: done or
--                     failed (with the reason). Its primary key is what makes
--                     the queue consumer idempotent: a message delivered twice
--                     finds its rows here and writes nothing new. The
--                     movement and its row are written in one transaction.
CREATE TABLE IF NOT EXISTS stock_imports (
  org_id         text NOT NULL,
  import_id      uuid NOT NULL,
  user_id        text NOT NULL,
  file_name      text CHECK (file_name IS NULL OR length(file_name) <= 120),
  total_rows     integer NOT NULL CHECK (total_rows > 0),
  status         text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'refused')),
  refused_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS stock_import_rows (
  org_id     text NOT NULL,
  import_id  uuid NOT NULL,
  row_number integer NOT NULL CHECK (row_number > 0),
  status     text NOT NULL CHECK (status IN ('done', 'failed')),
  sku        text,
  qty_change integer,
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES stock_imports (org_id, import_id),
  CHECK ((status = 'done' AND sku IS NOT NULL) OR (status = 'failed' AND reason IS NOT NULL))
);
