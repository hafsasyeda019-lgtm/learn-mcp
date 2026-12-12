-- 001: the client's sales history, loaded exactly as it arrived: one big
-- spreadsheet with one row per order line. This is the "before" picture.
-- We do NOT fix it here. Later migrations (002, 003, 004) normalize it.
--
-- It lives in its own schema, "staging", which is Postgres's word for a
-- folder of tables. Raw imports stay apart from the clean tables.
--
-- Problems planted on purpose, the kind real spreadsheets have:
--   * every row repeats the customer's name, email and city, and the
--     product's name, category and price
--   * one customer moved mid-year and only half their rows were updated
--   * a few cells hold several products ("Gel Pen (Blue), A5 Notebook")
--   * one row has a mistyped category ("paper" instead of "Paper")
--   * one customer has a single order, so deleting it loses the customer

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  line_no        serial PRIMARY KEY,  -- just the spreadsheet row number
  org_id         text NOT NULL,       -- the company this history belongs to
  order_ref      text NOT NULL,       -- e.g. SO-0042; repeats on every line of the order
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  -- These three are text, not numbers, because some cells hold a list
  -- like "2, 3". That is exactly what first normal form forbids.
  product_name   text NOT NULL,
  category       text NOT NULL,
  unit_price     text NOT NULL,
  quantity       text NOT NULL
);

-- A year of orders (2026), made with generate_series so the data is the same
-- every time the migration runs (no random numbers).
WITH customers (ci, name, email, city) AS (
  VALUES
    (0, 'Al-Noor Traders',     'orders@alnoor.example',      'Hyderabad'),
    (1, 'City Corner Mart',    'buying@citycorner.example',  'Lahore'),
    (2, 'Green Leaf Grocers',  'hello@greenleaf.example',    'Islamabad'),
    (3, 'Saddar Stationers',   'shop@saddar.example',        'Karachi'),
    (4, 'Five Rivers Supply',  'po@fiverivers.example',      'Multan'),
    (5, 'Harbour Office Mart', 'admin@harbour.example',      'Karachi'),
    (6, 'Peshawar Paper House','sales@pph.example',          'Peshawar')
),
products (pi, name, category, price) AS (
  VALUES
    (0, 'Gel Pen (Blue)',      'Writing',  1.20),
    (1, 'Gel Pen (Black)',     'Writing',  1.20),
    (2, 'Highlighter Set',     'Writing',  4.50),
    (3, 'A5 Notebook',         'Paper',    3.50),
    (4, 'A4 Copy Paper (500)', 'Paper',    6.75),
    (5, 'Sticky Notes',        'Paper',    2.10),
    (6, 'Stapler',             'Desk',     8.90),
    (7, 'Paper Clips (100)',   'Desk',     1.05),
    (8, 'File Folder (10)',    'Desk',     5.40)
),
-- 240 orders spread across the year, each by one of the 7 customers.
orders AS (
  SELECT n, DATE '2026-01-02' + (n * 363 / 240) AS order_date, (n * 5) % 7 AS ci
  FROM generate_series(1, 240) AS n
),
-- Each order has 1, 2 or 3 lines.
lines AS (
  SELECT o.n, o.order_date, o.ci, k
  FROM orders o, generate_series(1, 1 + o.n % 3) AS k
)
INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT
  'stockroom-demo',
  'SO-' || lpad(l.n::text, 4, '0'),
  l.order_date,
  c.name,
  c.email,
  -- Al-Noor moved to Karachi on 1 July, but only every other row was updated.
  CASE WHEN c.ci = 0 AND l.order_date >= DATE '2026-07-01' AND l.n % 2 = 0
       THEN 'Karachi' ELSE c.city END,
  p.name,
  p.category,
  -- The A5 Notebook's price went up 10% on 1 July (a real price change).
  (CASE WHEN p.pi = 3 AND l.order_date >= DATE '2026-07-01'
        THEN round(p.price * 1.10, 2) ELSE p.price END)::text,
  (1 + (l.n + l.k) % 5)::text
FROM lines l
JOIN customers c USING (ci)
-- (n * 2 + k * 4) % 9 picks a different product for each line of an order
-- and, across the year, sells every product.
JOIN products p ON p.pi = (l.n * 2 + l.k * 4) % 9;

-- Hand-typed rows, like the ones people add to a spreadsheet later.
INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
VALUES
  -- A customer with only one order (used to show the delete problem).
  ('stockroom-demo', 'SO-0241', DATE '2026-11-20', 'Bright Books', 'info@brightbooks.example', 'Quetta',
   'A5 Notebook', 'Paper', '3.85', '12'),
  -- Several products squeezed into one cell (breaks first normal form).
  ('stockroom-demo', 'SO-0242', DATE '2026-12-01', 'City Corner Mart', 'buying@citycorner.example', 'Lahore',
   'Gel Pen (Blue), A5 Notebook', 'Writing, Paper', '1.20, 3.85', '10, 4'),
  ('stockroom-demo', 'SO-0243', DATE '2026-12-02', 'Saddar Stationers', 'shop@saddar.example', 'Karachi',
   'Stapler, Paper Clips (100), Sticky Notes', 'Desk, Desk, Paper', '8.90, 1.05, 2.10', '1, 5, 3'),
  ('stockroom-demo', 'SO-0244', DATE '2026-12-03', 'Green Leaf Grocers', 'hello@greenleaf.example', 'Islamabad',
   'Highlighter Set, File Folder (10)', 'Writing, Desk', '4.50, 5.40', '2, 2'),
  -- A typo: "paper" instead of "Paper", so a report by category splits it in two.
  ('stockroom-demo', 'SO-0245', DATE '2026-12-04', 'Five Rivers Supply', 'po@fiverivers.example', 'Multan',
   'Sticky Notes', 'paper', '2.10', '6');
