// The SQL that copies the demo company's sales ("stockroom-demo") into another
// company. Shared by scripts/seed-my-company.ts (your own company) and the
// tests (each test company), so both copy exactly the same way.
//
// Each statement copies one table, matching rows by their natural names
// (category name, customer email, product name, order ref), because the new
// company's rows get new id numbers. $1 is the new company, $2 the demo one.
// ON CONFLICT DO NOTHING makes it safe to run twice.

export const DEMO_ORG = "stockroom-demo";

export const SEED_STEPS: ReadonlyArray<readonly [table: string, sql: string]> = [
  // The messy sheet too, so compare_designs has something to compare. It has
  // no unique key to conflict on, so it is copied only if the company has none.
  ["staging.flat_sales", `INSERT INTO staging.flat_sales
     (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
      product_name, category, unit_price, quantity)
     SELECT $1, order_ref, order_date, customer_name, customer_email, customer_city,
            product_name, category, unit_price, quantity
     FROM staging.flat_sales
     WHERE org_id = $2
       AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)
     ORDER BY line_no`],
  ["categories", `INSERT INTO categories (org_id, name)
     SELECT $1, name FROM categories WHERE org_id = $2 ORDER BY category_id
     ON CONFLICT (org_id, name) DO NOTHING`],
  ["customers", `INSERT INTO customers (org_id, name, email, city)
     SELECT $1, name, email, city FROM customers WHERE org_id = $2 ORDER BY customer_id
     ON CONFLICT (org_id, email) DO NOTHING`],
  // Step 08: the description too (migration 008), so find_products has
  // something to search once `npm run embed` has embedded it.
  ["products", `INSERT INTO products (org_id, name, category_id, list_price, description)
     SELECT $1, p.name, mine.category_id, p.list_price, p.description
     FROM products p
     JOIN categories demo ON demo.org_id = $2 AND demo.category_id = p.category_id
     JOIN categories mine ON mine.org_id = $1 AND mine.name = demo.name
     WHERE p.org_id = $2 ORDER BY p.product_id
     ON CONFLICT (org_id, name) DO UPDATE SET description = EXCLUDED.description WHERE products.description IS NULL`],
  ["orders", `INSERT INTO orders (org_id, order_ref, order_date, customer_id)
     SELECT $1, o.order_ref, o.order_date, mine.customer_id
     FROM orders o
     JOIN customers demo ON demo.org_id = $2 AND demo.customer_id = o.customer_id
     JOIN customers mine ON mine.org_id = $1 AND mine.email = demo.email
     WHERE o.org_id = $2 ORDER BY o.order_id
     ON CONFLICT (org_id, order_ref) DO NOTHING`],
  ["order_items", `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, mo.order_id, mp.product_id, i.quantity, i.unit_price
     FROM order_items i
     JOIN orders   d_o ON d_o.org_id = $2 AND d_o.order_id = i.order_id
     JOIN orders   mo  ON mo.org_id  = $1 AND mo.order_ref = d_o.order_ref
     JOIN products d_p ON d_p.org_id = $2 AND d_p.product_id = i.product_id
     JOIN products mp  ON mp.org_id  = $1 AND mp.name = d_p.name
     WHERE i.org_id = $2
     ON CONFLICT (org_id, order_id, product_id) DO NOTHING`],
];
