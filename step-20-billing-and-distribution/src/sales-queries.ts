// Step 06: every SQL statement the sales tools can run. Nothing else.
//
// What changed in step 06: every function takes a Tx (an open transaction
// from forTenant in db.ts) instead of a connection string, and there are three
// new pieces: listOrders (cursor pagination), getSalesSummary and createOrder.
// Row-level security now hides other companies' rows inside Postgres too, but
// every query STILL says WHERE org_id = $1. The two guards catch different
// bugs (see NOTES.md and test/query-check.test.ts).
//
// The model never writes SQL. It picks a named question (an enum), and we run
// the fixed query below for it. Every value travels as a parameter ($1, $2...),
// apart from the SQL text, so no input can change what a query does.
//
// Every query that reads business rows starts from WHERE org_id = $1, and $1
// is always the company from the caller's verified token (see index.ts),
// never something the model typed. org_id is also in every join, matching the
// composite keys, so a join can't wander into another company's rows.
import { z } from "zod";
import type { Tx } from "./db";

// ---- Shared result shapes.

// One cell of a result table: text, a number, or empty.
const cell = z.union([z.string(), z.number(), z.null()]);
export const resultRow = z.record(z.string(), cell);
export type ResultRow = z.infer<typeof resultRow>;

// Postgres sends counts (bigint) and money (numeric) as strings, because they
// can be bigger or more exact than a JavaScript number. Our values are small,
// so each query casts them (::int, ::float8) and the model gets real numbers.
const REVENUE = "round(sum(i.quantity * i.unit_price), 2)::float8";

// ---- answer_business_question: ten named questions.

export const QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "orders_per_customer",
  "products_never_sold",
  "inactive_customers",
  "price_changes",
] as const;
export type Question = (typeof QUESTIONS)[number];

// Step 19: the questions answer_business_question still offers. The other five
// are rankings and trends, which belong on a chart, so only get_sales_summary
// and show_dashboard use them. In steps 17 and 18 both tools offered them, and
// Claude and ChatGPT kept picking the one without a chart (evals E02 and E03).
export const ASK_QUESTIONS = ["average_order_value", "orders_per_customer", "products_never_sold", "inactive_customers", "price_changes"] as const satisfies readonly Question[];

// One line per question, for the tool description and the text result.
export const QUESTION_HELP: Record<Question, string> = {
  monthly_revenue: "revenue and number of orders for each month",
  top_products: "products ranked by revenue, with units sold",
  best_customers: "customers (shops) ranked by revenue, with their city and order count",
  revenue_by_category: "revenue and units for each product category",
  revenue_by_city: "revenue for each customer city",
  average_order_value: "number of orders, total revenue and the average order value",
  orders_per_customer: "how many orders each customer placed (including zero)",
  products_never_sold: "catalog products with no sales in the period",
  inactive_customers: "customers with no orders in the period, with their last order date",
  price_changes: "products sold at a price different from today's list price",
};

// The date range, when given, limits which ORDERS count. Each query uses the
// same pattern: ($2::date IS NULL OR o.order_date >= $2), so "no date" means
// "all time". $4 is the row limit.
const IN_RANGE = "($2::date IS NULL OR o.order_date >= $2) AND ($3::date IS NULL OR o.order_date <= $3)";

// Orders joined to their lines. Queries add more JOINs after this, then
// SALES_WHERE: inside the company and the date range.
const SALES_FROM = `
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id`;
const SALES_WHERE = `WHERE o.org_id = $1 AND ${IN_RANGE}`;

const QUESTION_SQL: Record<Question, string> = {
  monthly_revenue: `
    SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
           count(DISTINCT o.order_id)::int AS orders,
           ${REVENUE} AS revenue
    ${SALES_FROM}
    ${SALES_WHERE}
    GROUP BY 1 ORDER BY 1 LIMIT $4`,

  top_products: `
    SELECT p.name AS product, c.name AS category,
           sum(i.quantity)::int AS units, ${REVENUE} AS revenue
    ${SALES_FROM}
    JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
    JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    ${SALES_WHERE}
    GROUP BY p.name, c.name ORDER BY revenue DESC, product LIMIT $4`,

  best_customers: `
    SELECT cu.name AS customer, cu.city,
           count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
    ${SALES_FROM}
    JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    ${SALES_WHERE}
    GROUP BY cu.name, cu.city ORDER BY revenue DESC, customer LIMIT $4`,

  revenue_by_category: `
    SELECT c.name AS category, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
    ${SALES_FROM}
    JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
    JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    ${SALES_WHERE}
    GROUP BY c.name ORDER BY revenue DESC LIMIT $4`,

  revenue_by_city: `
    SELECT cu.city, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
    ${SALES_FROM}
    JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    ${SALES_WHERE}
    GROUP BY cu.city ORDER BY revenue DESC LIMIT $4`,

  // One row. $4 isn't needed here, but every query takes the same parameters.
  average_order_value: `
    SELECT count(*)::int AS orders,
           coalesce(round(sum(total), 2), 0)::float8 AS revenue,
           coalesce(round(avg(total), 2), 0)::float8 AS average_order_value
    FROM (
      SELECT o.order_id, sum(i.quantity * i.unit_price) AS total
      ${SALES_FROM}
      ${SALES_WHERE}
      GROUP BY o.order_id
    ) AS per_order
    WHERE $4::int > 0`,

  // LEFT JOIN keeps customers with no orders in the period (count 0). The date
  // range goes in the join, not the WHERE, or those customers would vanish.
  orders_per_customer: `
    SELECT cu.name AS customer, cu.city, count(o.order_id)::int AS orders
    FROM customers cu
    LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id AND ${IN_RANGE}
    WHERE cu.org_id = $1
    GROUP BY cu.name, cu.city ORDER BY orders DESC, customer LIMIT $4`,

  // Only possible because products have their own table (3NF): in the flat
  // sheet, a product that never sold doesn't exist at all.
  products_never_sold: `
    SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price
    FROM products p
    JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE p.org_id = $1
      AND NOT EXISTS (
        SELECT 1 FROM order_items i
        JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
        WHERE i.org_id = p.org_id AND i.product_id = p.product_id AND ${IN_RANGE})
    ORDER BY product LIMIT $4`,

  inactive_customers: `
    SELECT cu.name AS customer, cu.city,
           (SELECT to_char(max(o2.order_date), 'YYYY-MM-DD') FROM orders o2
             WHERE o2.org_id = cu.org_id AND o2.customer_id = cu.customer_id) AS last_order_date
    FROM customers cu
    WHERE cu.org_id = $1
      AND NOT EXISTS (
        SELECT 1 FROM orders o
        WHERE o.org_id = cu.org_id AND o.customer_id = cu.customer_id AND ${IN_RANGE})
    ORDER BY last_order_date NULLS FIRST, customer LIMIT $4`,

  // The copy kept on purpose at work: each sale keeps the price paid, so we
  // can see where it differs from today's catalog price.
  price_changes: `
    SELECT p.name AS product, p.list_price::float8 AS list_price_today,
           min(i.unit_price)::float8 AS lowest_price_paid,
           max(i.unit_price)::float8 AS highest_price_paid,
           count(*) FILTER (WHERE i.unit_price <> p.list_price)::int AS lines_at_another_price
    ${SALES_FROM}
    JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
    ${SALES_WHERE}
    GROUP BY p.name, p.list_price
    HAVING count(*) FILTER (WHERE i.unit_price <> p.list_price) > 0
    ORDER BY lines_at_another_price DESC, product LIMIT $4`,
};

export interface DateRange {
  from?: string; // YYYY-MM-DD
  to?: string;
}

export async function answerQuestion(
  tx: Tx,
  orgId: string,
  question: Question,
  range: DateRange,
  limit: number,
): Promise<ResultRow[]> {
  return tx.query<ResultRow>(QUESTION_SQL[question], [orgId, range.from ?? null, range.to ?? null, limit]);
}

// ---- describe_schema: the five tables, read from Postgres's own catalog, so
// the answer is always the live design, not a copy that could go stale.

export const TABLE_PURPOSE: Record<string, string> = {
  categories: "Product groups (Writing, Paper, Desk). One row per category per company.",
  customers: "The shops that buy. One row per shop, so each shop's city is stored once.",
  products: "The catalog. Each product points to its category and has today's list price.",
  orders: "One row per order: when, and which customer. Points to customers.",
  order_items: "One row per product on an order: quantity and the price paid then (a copy kept on purpose).",
};
export const TABLES = Object.keys(TABLE_PURPOSE);

export const columnSchema = z.object({
  name: z.string(),
  type: z.string().describe("The Postgres data type."),
  required: z.boolean().describe("True when the column is NOT NULL."),
});
export const tableSchema = z.object({
  name: z.string(),
  purpose: z.string(),
  columns: z.array(columnSchema),
  primaryKey: z.string().describe("The columns that identify one row."),
  foreignKeys: z.array(z.string()).describe("Links to other tables, as Postgres states them."),
  unique: z.array(z.string()).describe("Columns that may not repeat within a company."),
});
export type TableInfo = z.infer<typeof tableSchema>;

export async function describeSchema(tx: Tx): Promise<TableInfo[]> {
  const columns = await tx.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `SELECT table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])
     ORDER BY table_name, ordinal_position`,
    [TABLES],
  );
  // pg_get_constraintdef gives each key as Postgres would write it, e.g.
  // "FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)".
  const constraints = await tx.query<{ table_name: string; kind: string; definition: string }>(
    `SELECT cl.relname AS table_name, con.contype AS kind, pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint con
     JOIN pg_class cl ON cl.oid = con.conrelid
     JOIN pg_namespace ns ON ns.oid = cl.relnamespace
     WHERE ns.nspname = 'public' AND cl.relname = ANY($1::text[]) AND con.contype IN ('p', 'f', 'u')
     ORDER BY cl.relname, con.contype, con.conname`,
    [TABLES],
  );

  return TABLES.map((name) => {
    const mine = constraints.filter((c) => c.table_name === name);
    const strip = (def: string) => def.replace(/^(PRIMARY KEY|UNIQUE) /, "");
    return {
      name,
      purpose: TABLE_PURPOSE[name],
      columns: columns
        .filter((c) => c.table_name === name)
        .map((c) => ({ name: c.column_name, type: c.data_type, required: c.is_nullable === "NO" })),
      primaryKey: strip(mine.find((c) => c.kind === "p")?.definition ?? ""),
      foreignKeys: mine.filter((c) => c.kind === "f").map((c) => c.definition),
      unique: mine.filter((c) => c.kind === "u").map((c) => strip(c.definition)),
    };
  });
}

// ---- compare_designs: the same question on the flat sheet and on the 3NF tables.

export const COMPARISONS = ["cities_per_customer", "revenue_by_city", "revenue_by_category", "total_revenue"] as const;
export type Comparison = (typeof COMPARISONS)[number];

// A flat-sheet row is only usable for sums when its quantity and price are
// single numbers. Rows with lists ("10, 4") break 1NF and must be skipped.
const READABLE = `quantity ~ '^[0-9]+$' AND unit_price ~ '^[0-9]+(\\.[0-9]+)?$'`;
const FLAT_REVENUE = `round(sum(quantity::int * unit_price::numeric) FILTER (WHERE ${READABLE}), 2)::float8`;

interface ComparisonSpec {
  explain: string; // what the anomaly is, for the model to tell the user
  key: string; // the column that names a row in both results
  value: string; // the column to compare
  flat: string;
  normalized: string;
}

const COMPARISON_SPECS: Record<Comparison, ComparisonSpec> = {
  cities_per_customer: {
    explain:
      "Update anomaly: the flat sheet copies the city onto every order line, so when a shop moved and only some rows were changed, " +
      "the shop ended up with two cities. The customers table stores each city once.",
    key: "customer",
    value: "cities",
    flat: `SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities
           FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY customer LIMIT 50`,
    normalized: `SELECT name AS customer, city AS cities FROM customers WHERE org_id = $1 ORDER BY customer LIMIT 50`,
  },
  revenue_by_city: {
    explain:
      "Because one shop has two cities in the flat sheet, its revenue is split between them, and rows holding lists of products " +
      "can't be added up at all. The normalized tables count each shop's revenue under its one city.",
    key: "city",
    value: "revenue",
    flat: `SELECT customer_city AS city, ${FLAT_REVENUE} AS revenue
           FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_city ORDER BY city LIMIT 50`,
    normalized: `SELECT cu.city, ${REVENUE} AS revenue
           FROM orders o
           JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
           WHERE o.org_id = $1 GROUP BY cu.city ORDER BY city LIMIT 50`,
  },
  revenue_by_category: {
    explain:
      "In the flat sheet a typo ('paper' for 'Paper') makes a category appear twice, and cells listing several categories " +
      "('Writing, Paper') form groups of their own. The categories table spells each category once.",
    key: "category",
    value: "revenue",
    flat: `SELECT category, ${FLAT_REVENUE} AS revenue
           FROM staging.flat_sales WHERE org_id = $1 GROUP BY category ORDER BY category LIMIT 50`,
    normalized: `SELECT c.name AS category, ${REVENUE} AS revenue
           FROM order_items i
           JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
           JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
           WHERE i.org_id = $1 GROUP BY c.name ORDER BY category LIMIT 50`,
  },
  total_revenue: {
    explain:
      "The flat sheet can only add up rows whose quantity and price are single numbers, so its total misses the rows that list " +
      "several products in one cell (a first normal form problem). The normalized total includes every line.",
    key: "measure",
    value: "revenue",
    flat: `SELECT 'total' AS measure, ${FLAT_REVENUE} AS revenue FROM staging.flat_sales WHERE org_id = $1`,
    normalized: `SELECT 'total' AS measure, coalesce(${REVENUE}, 0) AS revenue
           FROM order_items i WHERE i.org_id = $1`,
  },
};

export interface ComparisonResult {
  explain: string;
  flat: ResultRow[];
  normalized: ResultRow[];
  flatRowsSkipped: number;
  differences: string[];
}

export async function compareDesigns(tx: Tx, orgId: string, comparison: Comparison): Promise<ComparisonResult> {
  const spec = COMPARISON_SPECS[comparison];
  const flat = await tx.query<ResultRow>(spec.flat, [orgId]);
  const normalized = await tx.query<ResultRow>(spec.normalized, [orgId]);
  const skipped = await tx.query<{ skipped: number }>(
    `SELECT count(*) FILTER (WHERE NOT (${READABLE}))::int AS skipped FROM staging.flat_sales WHERE org_id = $1`,
    [orgId],
  );

  // Line the two results up by their key and list every place they disagree.
  const byKey = (rows: ResultRow[]) => new Map(rows.map((r) => [String(r[spec.key]), r[spec.value]]));
  const f = byKey(flat);
  const n = byKey(normalized);
  const differences: string[] = [];
  for (const key of new Set([...f.keys(), ...n.keys()])) {
    const a = f.get(key);
    const b = n.get(key);
    if (a === undefined) differences.push(`${key}: only in the normalized tables (${b})`);
    else if (b === undefined) differences.push(`${key}: only in the flat sheet (${a})`);
    else if (a !== b) differences.push(`${key}: flat sheet says ${a}, normalized tables say ${b}`);
  }
  return { explain: spec.explain, flat, normalized, flatRowsSkipped: skipped[0]?.skipped ?? 0, differences };
}

// ---- Step 06: list_orders, with filters and cursor pagination.
//
// A cursor is a bookmark: "the last order you saw". The next page starts just
// after it. We sort newest first by (order_date, order_id), and the cursor
// holds those two values, so a page is "rows before this one": an index
// lookup, not "skip the first 400 rows", and it never repeats or skips a row
// when new orders arrive between pages. It is base64 JSON, opaque to the model.

export const orderRow = z.object({
  order_ref: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.number().int(),
  units: z.number().int(),
  total: z.number(),
});
export type OrderRow = z.infer<typeof orderRow>;

interface Cursor {
  d: string; // order_date of the last row, YYYY-MM-DD
  id: number; // order_id of the last row
}
const encodeCursor = (c: Cursor) => btoa(JSON.stringify(c));
export function decodeCursor(text: string): Cursor | undefined {
  try {
    const c = JSON.parse(atob(text));
    if (typeof c.d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(c.d) && Number.isInteger(c.id)) return { d: c.d, id: c.id };
  } catch {
    // fall through: a cursor we can't read is simply invalid
  }
  return undefined;
}

// A filter like "noor" becomes ILIKE '%noor%'. % and _ typed by the user are
// matched literally, not as wildcards.
const contains = (text?: string) => (text ? `%${text.replace(/[\\%_]/g, "\\$&")}%` : null);

export interface OrderFilters extends DateRange {
  customer?: string;
  product?: string;
}

export async function listOrders(
  tx: Tx,
  orgId: string,
  filters: OrderFilters,
  cursor: Cursor | undefined,
  limit: number,
): Promise<{ orders: OrderRow[]; nextCursor: string | null }> {
  const rows = await tx.query<OrderRow & { order_id: number }>(
    `SELECT o.order_id, o.order_ref, to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
            cu.name AS customer, cu.city,
            count(*)::int AS lines, sum(i.quantity)::int AS units, ${REVENUE} AS total
     ${SALES_FROM}
     JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     ${SALES_WHERE}
       AND ($4::text IS NULL OR cu.name ILIKE $4 OR cu.email ILIKE $4)
       AND ($5::text IS NULL OR EXISTS (
             SELECT 1 FROM order_items i2
             JOIN products p ON p.org_id = i2.org_id AND p.product_id = i2.product_id
             WHERE i2.org_id = o.org_id AND i2.order_id = o.order_id AND p.name ILIKE $5))
       AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
     GROUP BY o.order_id, o.order_ref, o.order_date, cu.name, cu.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $8`,
    [orgId, filters.from ?? null, filters.to ?? null, contains(filters.customer), contains(filters.product), cursor?.d ?? null, cursor?.id ?? null, limit + 1],
  );
  // We asked for one row more than the page: if it came back, there is a next page.
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = rows.length > limit && last ? encodeCursor({ d: last.order_date, id: last.order_id }) : null;
  return { orders: page.map(({ order_id: _id, ...rest }) => rest), nextCursor };
}

// ---- Step 06: get_sales_summary, reusing answer_business_question's queries.

export const SUMMARY_GROUPS = ["month", "product", "customer", "category", "city"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];
const SUMMARY_QUESTION: Record<SummaryGroup, Question> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
  category: "revenue_by_category",
  city: "revenue_by_city",
};

export async function getSalesSummary(
  tx: Tx,
  orgId: string,
  groupBy: SummaryGroup,
  range: DateRange,
  limit: number,
): Promise<{ totals: ResultRow; rows: ResultRow[] }> {
  const [totals] = await answerQuestion(tx, orgId, "average_order_value", range, 1);
  const rows = await answerQuestion(tx, orgId, SUMMARY_QUESTION[groupBy], range, limit);
  return { totals: totals ?? { orders: 0, revenue: 0, average_order_value: 0 }, rows };
}

// ---- Step 06: create_order, one transaction for the order and its lines.
//
// forTenant has already opened the transaction. If anything here throws, the
// whole order is rolled back: never an order with half its lines.

// A problem the user can fix (unknown customer, unknown product). The tool
// turns it into a clear, recoverable error. Its message never says whether
// the thing exists in ANOTHER company: "not found" reads the same either way.
export class OrderInputError extends Error {}

export interface NewOrder {
  customer: string; // the shop's exact name or email
  orderDate: string; // YYYY-MM-DD
  items: { product: string; quantity: number }[];
  // Step 11: the draft this order came from (submit_draft), stored with the
  // order so the same draft can never become two orders (migration 010).
  draftId?: string;
}

export const createdOrder = z.object({
  order_ref: z.string(),
  order_date: z.string(),
  customer: z.string(),
  items: z.array(z.object({ product: z.string(), quantity: z.number().int(), unit_price: z.number(), line_total: z.number() })),
  total: z.number(),
});
export type CreatedOrder = z.infer<typeof createdOrder>;

export async function createOrder(tx: Tx, orgId: string, order: NewOrder): Promise<CreatedOrder> {
  const customers = await tx.query<{ customer_id: number; name: string }>(
    `SELECT customer_id, name FROM customers
     WHERE org_id = $1 AND (lower(email) = lower($2) OR lower(name) = lower($2))`,
    [orgId, order.customer],
  );
  if (customers.length === 0) {
    throw new OrderInputError(`No customer called "${order.customer}" was found. Check the shop's exact name or email (list_orders shows customer names), then try again.`);
  }
  if (customers.length > 1) {
    throw new OrderInputError(`More than one customer matches "${order.customer}". Use the shop's email address instead.`);
  }
  const customer = customers[0];

  const names = order.items.map((i) => i.product.toLowerCase());
  const products = await tx.query<{ product_id: number; name: string; list_price: number }>(
    `SELECT product_id, name, list_price::float8 AS list_price FROM products
     WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
    [orgId, names],
  );
  const missing = order.items.filter((i) => !products.some((p) => p.name.toLowerCase() === i.product.toLowerCase()));
  if (missing.length) {
    throw new OrderInputError(
      `No product called ${missing.map((m) => `"${m.product}"`).join(", ")} was found. Use the exact product names (answer_business_question with top_products lists them), then try again.`,
    );
  }

  // The next reference number, e.g. SO-0246. If two orders race for the same
  // number, the UNIQUE (org_id, order_ref) constraint refuses the second one,
  // its transaction rolls back, and the tool asks to try again.
  const [{ next }] = await tx.query<{ next: number }>(
    `SELECT coalesce(max(substring(order_ref FROM '^SO-([0-9]+)$')::int), 0) + 1 AS next
     FROM orders WHERE org_id = $1`,
    [orgId],
  );
  const orderRef = `SO-${String(next).padStart(4, "0")}`;
  const [{ order_id }] = await tx.query<{ order_id: number }>(
    `INSERT INTO orders (org_id, order_ref, order_date, customer_id, draft_id) VALUES ($1, $2, $3, $4, $5) RETURNING order_id`,
    [orgId, orderRef, order.orderDate, customer.customer_id, order.draftId ?? null],
  );

  // unit_price is COPIED from today's list price, as designed in step 05: a
  // later price change must not change this sale.
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
  const lines = order.items.map((i) => {
    const p = byName.get(i.product.toLowerCase())!;
    return { product_id: p.product_id, product: p.name, quantity: i.quantity, unit_price: p.list_price };
  });
  await tx.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, p.product_id, x.quantity, p.list_price
     FROM unnest($3::int[], $4::int[]) AS x(product_id, quantity)
     JOIN products p ON p.org_id = $1 AND p.product_id = x.product_id`,
    [orgId, order_id, lines.map((l) => l.product_id), lines.map((l) => l.quantity)],
  );

  const items = lines.map((l) => ({
    product: l.product,
    quantity: l.quantity,
    unit_price: l.unit_price,
    line_total: Math.round(l.quantity * l.unit_price * 100) / 100,
  }));
  const total = Math.round(items.reduce((sum, i) => sum + i.quantity * i.unit_price, 0) * 100) / 100;
  return { order_ref: orderRef, order_date: order.orderDate, customer: customer.name, items, total };
}

// ---- Step 11: the order a draft already became, if any.
//
// submit_draft calls this first. If the order was saved but the draft wasn't
// cleared (a dropped connection, a retry), it returns that order instead of
// creating a second one.
export async function orderForDraft(tx: Tx, orgId: string, draftId: string): Promise<CreatedOrder | undefined> {
  const rows = await tx.query<{ order_ref: string }>(`SELECT order_ref FROM orders WHERE org_id = $1 AND draft_id = $2`, [orgId, draftId]);
  if (!rows.length) return undefined;
  const detail = await getOrder(tx, orgId, rows[0].order_ref);
  if (!detail) return undefined;
  const { city: _city, ...order } = detail;
  return order;
}

// ---- Step 07: get_order, one order by its reference (e.g. SO-0042).
//
// "Not found" reads the same whether the order doesn't exist or belongs to
// another company: the answer must never confirm another company's order.
export const orderDetail = z.object({
  order_ref: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string().nullable(),
  items: z.array(z.object({ product: z.string(), quantity: z.number().int(), unit_price: z.number(), line_total: z.number() })),
  total: z.number(),
});
export type OrderDetail = z.infer<typeof orderDetail>;

export async function getOrder(tx: Tx, orgId: string, orderRef: string): Promise<OrderDetail | undefined> {
  const rows = await tx.query<{ order_ref: string; order_date: string; customer: string; city: string | null; product: string; quantity: number; unit_price: number }>(
    `SELECT o.order_ref, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, cu.name AS customer, cu.city,
            p.name AS product, i.quantity, i.unit_price::float8 AS unit_price
     FROM orders o
     JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
     JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE o.org_id = $1 AND upper(o.order_ref) = upper($2)
     ORDER BY p.name`,
    [orgId, orderRef],
  );
  if (rows.length === 0) return undefined;
  const items = rows.map((r) => ({
    product: r.product,
    quantity: r.quantity,
    unit_price: r.unit_price,
    line_total: Math.round(r.quantity * r.unit_price * 100) / 100,
  }));
  const total = Math.round(items.reduce((s, i) => s + i.quantity * i.unit_price, 0) * 100) / 100;
  const { order_ref, order_date, customer, city } = rows[0];
  return { order_ref, order_date, customer, city, items, total };
}

// ---- Step 09: open_order_form, the choices for the order form widget.
//
// The company's own customers and products, nothing else: WHERE org_id = $1
// plus row-level security, exactly like the other queries. Capped, so the
// widget's payload stays small.
export const MAX_FORM_OPTIONS = 200;

export const orderFormOptions = z.object({
  customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
  products: z.array(z.object({ name: z.string(), list_price: z.number() })),
});
export type OrderFormOptions = z.infer<typeof orderFormOptions>;

export async function getOrderFormOptions(tx: Tx, orgId: string): Promise<OrderFormOptions> {
  const customers = await tx.query<{ name: string; email: string; city: string }>(
    `SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT $2`,
    [orgId, MAX_FORM_OPTIONS],
  );
  const products = await tx.query<{ name: string; list_price: number }>(
    `SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT $2`,
    [orgId, MAX_FORM_OPTIONS],
  );
  return { customers, products };
}

// Step 19: an empty "who didn't order?" list means good news only if there are
// customers (or products) at all. Found in the evaluation: an app told a
// company with no data that "every customer ordered".
export async function catalogIsEmpty(tx: Tx, orgId: string, of: "customers" | "products"): Promise<boolean> {
  // `of` is one of two fixed words, never text from a caller.
  const rows = await tx.query<{ found: boolean }>(`SELECT EXISTS (SELECT 1 FROM ${of} WHERE org_id = $1) AS found`, [orgId]);
  return !rows[0]?.found;
}
