-- 003: SECOND NORMAL FORM (2NF)
--
-- The rule: when a table's key is made of several columns (a composite key),
-- every other column must depend on the WHOLE key, not just part of it.
--
-- staging.sales_1nf has the key (order_ref, product_name). Ask of each column:
-- "to know this, do I need the order, the product, or both?"
--   order_date, customer_name, customer_email, customer_city
--       -> the ORDER alone. Part of the key: breaks 2NF.
--   category
--       -> the PRODUCT alone. Part of the key: breaks 2NF.
--   quantity, unit_price
--       -> BOTH: how many of THIS product on THIS order, at what price. OK.
--
-- The fix: move each group to a table keyed by the thing it depends on.
--   staging.orders_2nf       one row per order        key (org_id, order_ref)
--   staging.products_2nf     one row per product      key (org_id, product_name)
--   staging.order_lines_2nf  one row per order line   key (org_id, order_ref, product_name)
--
-- unit_price stays on the order line ON PURPOSE. The catalog price can change
-- (the A5 Notebook went up in July); the price a customer paid must not.
-- products_2nf.list_price is today's catalog price: the latest price sold at.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

CREATE TABLE staging.products_2nf (
  org_id       text          NOT NULL,
  product_name text          NOT NULL,
  category     text          NOT NULL,
  list_price   numeric(10,2) NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_ref    text          NOT NULL,
  product_name text          NOT NULL,
  quantity     integer       NOT NULL,
  unit_price   numeric(10,2) NOT NULL,
  PRIMARY KEY (org_id, order_ref, product_name),
  -- Foreign keys: a line can only point at an order and a product that exist.
  FOREIGN KEY (org_id, order_ref)    REFERENCES staging.orders_2nf   (org_id, order_ref),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- Each order once. DISTINCT folds the repeated order facts into one row; if
-- one order had two different dates or customers, the primary key would
-- refuse it, which is exactly the check we want.
INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

-- Each product once, with the price from its most recent sale.
INSERT INTO staging.products_2nf
SELECT DISTINCT ON (org_id, product_name) org_id, product_name, category, unit_price
FROM staging.sales_1nf
ORDER BY org_id, product_name, order_date DESC;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_ref, product_name, quantity, unit_price
FROM staging.sales_1nf;
