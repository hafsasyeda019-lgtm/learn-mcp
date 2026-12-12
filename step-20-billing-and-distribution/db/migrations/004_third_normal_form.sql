-- 004: THIRD NORMAL FORM (3NF), and the real tables the server will use.
--
-- The rule: no column depends on another column that isn't the key.
-- In other words, every fact is about the key, "the whole key, and nothing
-- but the key".
--
-- What breaks it in staging.orders_2nf (key: order_ref):
--   customer_city depends on customer_email (which shop it is), and the shop
--   depends on the order. City -> shop -> order is a chain, called a
--   "transitive dependency". So the city is copied onto every order of that
--   shop, and Al-Noor's orders still disagree: Hyderabad and Karachi.
-- What also breaks it in staging.products_2nf: the category name is a fact
--   about the category, repeated on every product in it.
--
-- The fix: each thing gets its own table, and the others point to it by key.
--   categories   one row per category
--   customers    one row per shop      (the city is written ONCE)
--   products     one row per product   -> points to its category
--   orders       one row per order     -> points to its customer
--   order_items  one row per line      -> points to its order and product
--
-- Multi-tenancy (book lesson 19.7): every row belongs to a company, org_id,
-- the company from step 4's sign-in. org_id is part of EVERY key, and every
-- foreign key includes it, so a row can never point at another company's row.
-- (org_id has no foreign key of its own: companies live in D1, a different
-- database.) Row-level security comes in step 6.
--
-- Constraints make the database enforce the rules itself:
--   NOT NULL  a value is required      CHECK   a value must make sense
--   UNIQUE    no duplicates            FOREIGN KEY  the row pointed at must exist

CREATE TABLE categories (
  org_id      text    NOT NULL,
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (name <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE customers (
  org_id      text    NOT NULL,
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (name <> ''),
  email       text    NOT NULL CHECK (email LIKE '%_@_%'),
  city        text    NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE products (
  org_id      text          NOT NULL,
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  name        text          NOT NULL CHECK (name <> ''),
  category_id integer       NOT NULL,
  -- Today's catalog price. A sale keeps its own price (order_items.unit_price).
  list_price  numeric(10,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text    NOT NULL,
  order_id    integer GENERATED ALWAYS AS IDENTITY,
  order_ref   text    NOT NULL,  -- the number people use, e.g. SO-0042
  order_date  date    NOT NULL,
  customer_id integer NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_ref),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL,
  order_id   integer       NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  -- A copy ON PURPOSE (it breaks 3NF deliberately): the price paid at the
  -- time of sale. If the catalog price changes later, old sales must not.
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id)   REFERENCES orders   (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Indexes for the questions the tools will ask ("orders by this customer",
-- "sales of this product"). Postgres indexes primary keys by itself, not
-- foreign keys.
CREATE INDEX orders_customer_idx     ON orders      (org_id, customer_id);
CREATE INDEX orders_date_idx         ON orders      (org_id, order_date);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);

-- Move the cleaned data in, for the demo company "stockroom-demo".

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category FROM staging.products_2nf ORDER BY 1, 2;

-- One row per shop. The sheet gave Al-Noor two cities, so we must DECIDE:
-- we trust its most recent order (Karachi). That choice is now made once.
INSERT INTO customers (org_id, name, email, city)
SELECT org_id, customer_name, customer_email, customer_city
FROM (
  SELECT DISTINCT ON (org_id, customer_email) *
  FROM staging.orders_2nf
  ORDER BY org_id, customer_email, order_date DESC
) AS latest
ORDER BY org_id, customer_name;

INSERT INTO products (org_id, name, category_id, list_price)
SELECT p.org_id, p.product_name, c.category_id, p.list_price
FROM staging.products_2nf p
JOIN categories c ON c.org_id = p.org_id AND c.name = p.category
ORDER BY p.org_id, p.product_name;

INSERT INTO orders (org_id, order_ref, order_date, customer_id)
SELECT o.org_id, o.order_ref, o.order_date, cu.customer_id
FROM staging.orders_2nf o
JOIN customers cu ON cu.org_id = o.org_id AND cu.email = o.customer_email
ORDER BY o.org_id, o.order_ref;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf l
JOIN orders   o ON o.org_id = l.org_id AND o.order_ref = l.order_ref
JOIN products p ON p.org_id = l.org_id AND p.name = l.product_name;
