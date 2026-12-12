-- 002: FIRST NORMAL FORM (1NF)
--
-- The rule: every cell holds ONE value, and there are no lists or repeating
-- groups ("Stapler, Paper Clips (100), Sticky Notes" in one cell is a list).
--
-- What breaks it in staging.flat_sales: product_name, category, unit_price and
-- quantity, on the rows where someone typed several products into one cell
-- (orders SO-0242, SO-0243 and SO-0244).
--
-- The fix: split each list so every product gets its own row, and give each
-- column a real type (numbers become numeric and integer, not text). We also
-- tidy the category spelling ("paper" -> "Paper"), because 1NF also means one
-- value written one way, so a report by category doesn't split in two.
--
-- After this, a row is identified by (org_id, order_ref, product_name): one
-- order can't list the same product twice. That is this table's primary key.

CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_ref      text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(10,2) NOT NULL,
  quantity       integer       NOT NULL,
  PRIMARY KEY (org_id, order_ref, product_name)
);

INSERT INTO staging.sales_1nf
SELECT
  f.org_id, f.order_ref, f.order_date,
  f.customer_name, f.customer_email, f.customer_city,
  item.product_name,
  initcap(item.category),          -- "paper" becomes "Paper"
  item.unit_price::numeric(10,2),  -- now a real number
  item.quantity::integer
FROM staging.flat_sales AS f
-- unnest() with several lists walks them side by side: the 1st product goes
-- with the 1st category, 1st price and 1st quantity, and so on. A row that
-- holds only one product simply gives back one row.
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ', '),
  string_to_array(f.category,     ', '),
  string_to_array(f.unit_price,   ', '),
  string_to_array(f.quantity,     ', ')
) AS item(product_name, category, unit_price, quantity);
