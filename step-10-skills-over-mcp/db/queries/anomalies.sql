-- Step 05, part 4: what goes wrong in the flat spreadsheet.
-- Run these one at a time in the Neon SQL Editor, on the dev branch.
-- Before each one, write down what you think it will return.

-- 0. A first look: how many rows, and a few of them.
SELECT count(*) AS rows FROM staging.flat_sales;
SELECT * FROM staging.flat_sales ORDER BY line_no LIMIT 10;

-- 1. UPDATE problem: the customer's city is stored on every row, so when
--    Al-Noor moved, half the rows were missed. Which city is right?
SELECT customer_name, customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE customer_name = 'Al-Noor Traders'
GROUP BY customer_name, customer_city;

-- 2. INSERT problem: Stockroom starts selling a Desk Organizer. Where can
--    its name, category and price go? Only in an order line, so this needs
--    a made-up order and customer. (Read it; don't run it.)
-- INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email,
--   customer_city, product_name, category, unit_price, quantity)
-- VALUES ('stockroom-demo', '???', current_date, '???', '???', '???',
--   'Desk Organizer', 'Desk', '12.00', '0');

-- 3. DELETE problem: Bright Books has one order. If that order is cancelled
--    and its row deleted, every fact about Bright Books (email, city) goes too.
--    We don't really delete anything: FILTER counts as if SO-0241 were gone.
SELECT count(*) AS bright_books_rows FROM staging.flat_sales WHERE customer_name = 'Bright Books';
SELECT count(DISTINCT customer_name) AS shops_now,
       count(DISTINCT customer_name) FILTER (WHERE order_ref <> 'SO-0241') AS shops_after_delete
FROM staging.flat_sales;

-- 4. Bonus, first normal form: cells with more than one value. Try to add up
--    the quantity column and Postgres refuses, because '10, 4' is not a number.
SELECT order_ref, product_name, quantity FROM staging.flat_sales WHERE product_name LIKE '%,%';
-- SELECT sum(quantity::int) FROM staging.flat_sales;   -- fails: invalid input syntax for type integer

-- 5. Bonus, the typo: one category name spelled two ways.
SELECT category, count(*) FROM staging.flat_sales WHERE category ILIKE 'paper' GROUP BY category;
