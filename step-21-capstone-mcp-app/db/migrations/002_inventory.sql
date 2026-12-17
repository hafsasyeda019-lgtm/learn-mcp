-- 002: Stockroom Inventory's business tables, normalized to 3NF.
--
-- Every table carries org_id, and it is part of every primary and foreign
-- key, so a row can only ever point at rows of its OWN company: a purchase
-- order line can't name another company's product even by mistake.
--
--   suppliers               who the company buys from
--   products                what it stocks, with its reorder rule
--   stock_movements         every change to stock, one row each (+ in, - out)
--   stock_on_hand (view)    a product's stock = the sum of its movements
--   purchase_orders         an order to a supplier and where it is
--   purchase_order_lines    what the order asks for
--   purchase_order_history  what happened to the order, and when
--
-- Why stock is a sum of movements and not one number: two clerks scanning
-- the same item at the same moment each INSERT a row inside their own
-- transaction. Nothing is overwritten, so no scan is lost, and the history
-- says who changed what (book lesson 19.1).

CREATE TABLE IF NOT EXISTS suppliers (
  org_id          text NOT NULL,
  supplier_id     integer GENERATED ALWAYS AS IDENTITY,
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email           text CHECK (email IS NULL OR length(email) <= 200),
  lead_time_days  integer NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 120),
  -- Free text written by a manager, e.g. payment terms. Shown to the model
  -- as quoted data, never as instructions (injection test).
  terms           text CHECK (terms IS NULL OR length(terms) <= 500),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS products (
  org_id          text NOT NULL,
  product_id      integer GENERATED ALWAYS AS IDENTITY,
  sku             text NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,31}$'),
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  unit            text NOT NULL DEFAULT 'each' CHECK (length(unit) BETWEEN 1 AND 20),
  unit_cost       numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  -- The reorder rule: when stock falls to reorder_level or below, order reorder_qty.
  reorder_level   integer NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  reorder_qty     integer NOT NULL DEFAULT 1 CHECK (reorder_qty BETWEEN 1 AND 100000),
  supplier_id     integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS stock_movements (
  org_id       text NOT NULL,
  movement_id  bigint GENERATED ALWAYS AS IDENTITY,
  product_id   integer NOT NULL,
  -- received: goods in (a delivery); issued: goods out (sold, used);
  -- adjusted: a correction (damaged, lost, found); counted: a stock count set
  -- the stock to what was counted (the change can be 0).
  kind         text NOT NULL CHECK (kind IN ('received', 'issued', 'adjusted', 'counted')),
  qty_change   integer NOT NULL CHECK (qty_change BETWEEN -1000000 AND 1000000),
  reason       text CHECK (reason IS NULL OR length(reason) <= 300),
  -- Where the change came from, when a retry could repeat it: a purchase
  -- order line ('po:<id>:<line>') or an import row ('import:<id>:<row>').
  -- Unique per company, so a repeated delivery or queue message adds nothing.
  source_ref   text,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  CHECK (kind = 'counted' OR qty_change <> 0),
  CHECK (kind <> 'received' OR qty_change > 0),
  CHECK (kind <> 'issued' OR qty_change < 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_source ON stock_movements (org_id, source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS stock_movements_product ON stock_movements (org_id, product_id);

-- security_invoker: the view runs with the CALLER's rights, so the policies
-- on stock_movements apply through it (a plain view would skip them).
CREATE OR REPLACE VIEW stock_on_hand WITH (security_invoker = true) AS
  SELECT p.org_id, p.product_id, coalesce(sum(m.qty_change), 0)::int AS on_hand
  FROM products p
  LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.product_id
  GROUP BY p.org_id, p.product_id;

CREATE TABLE IF NOT EXISTS purchase_orders (
  org_id        text NOT NULL,
  po_id         uuid NOT NULL,
  -- Numbered per company (PO-1, PO-2, ...), so no company learns how many
  -- orders the others have.
  po_number     integer NOT NULL CHECK (po_number > 0),
  supplier_id   integer NOT NULL,
  status        text NOT NULL DEFAULT 'pending_approval'
                CHECK (status IN ('pending_approval', 'approved', 'sent', 'received', 'rejected', 'cancelled')),
  -- A note from the person who made the order. Quoted data, never instructions.
  note          text CHECK (note IS NULL OR length(note) <= 500),
  created_by    text NOT NULL,
  approved_by   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  approved_at   timestamptz,
  sent_at       timestamptz,
  expected_by   date,
  received_at   timestamptz,
  received_by   text,
  -- Why it ended without being received (rejected, cancelled, refused).
  end_reason    text,
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_number),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);
CREATE INDEX IF NOT EXISTS purchase_orders_status ON purchase_orders (org_id, status);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  org_id      text NOT NULL,
  po_id       uuid NOT NULL,
  line_no     smallint NOT NULL CHECK (line_no BETWEEN 1 AND 50),
  product_id  integer NOT NULL,
  quantity    integer NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- The cost agreed when the order was made; the product's cost may change later.
  unit_cost   numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS purchase_order_history (
  org_id      text NOT NULL,
  entry_id    bigint GENERATED ALWAYS AS IDENTITY,
  po_id       uuid NOT NULL,
  event       text NOT NULL CHECK (event IN ('created', 'approved', 'auto_approved', 'rejected', 'refused', 'expired', 'sent', 'reminder', 'received', 'cancelled')),
  by_user     text,
  detail      text CHECK (detail IS NULL OR length(detail) <= 500),
  -- One reminder per round: a retried Workflow step can't add it twice.
  dedupe_key  text,
  at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, entry_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS po_history_dedupe ON purchase_order_history (org_id, po_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

-- Per-company settings, cached in KV under org:<orgId>:settings (step 07).
CREATE TABLE IF NOT EXISTS company_settings (
  org_id              text PRIMARY KEY,
  currency            text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  -- Purchase orders above this total wait for a manager; at or below it the
  -- Workflow approves them on its own. 0 = every order needs a manager.
  po_approval_limit   numeric(12, 2) NOT NULL DEFAULT 50000 CHECK (po_approval_limit BETWEEN 0 AND 1000000000),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
