// Step 05: every SQL statement the sales tools can run. Nothing else.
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
import { query } from "./db";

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
  databaseUrl: string,
  orgId: string,
  question: Question,
  range: DateRange,
  limit: number,
): Promise<ResultRow[]> {
  return query<ResultRow>(databaseUrl, QUESTION_SQL[question], [orgId, range.from ?? null, range.to ?? null, limit]);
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

export async function describeSchema(databaseUrl: string): Promise<TableInfo[]> {
  const columns = await query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    databaseUrl,
    `SELECT table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])
     ORDER BY table_name, ordinal_position`,
    [TABLES],
  );
  // pg_get_constraintdef gives each key as Postgres would write it, e.g.
  // "FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)".
  const constraints = await query<{ table_name: string; kind: string; definition: string }>(
    databaseUrl,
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

export async function compareDesigns(databaseUrl: string, orgId: string, comparison: Comparison): Promise<ComparisonResult> {
  const spec = COMPARISON_SPECS[comparison];
  const flat = await query<ResultRow>(databaseUrl, spec.flat, [orgId]);
  const normalized = await query<ResultRow>(databaseUrl, spec.normalized, [orgId]);
  const skipped = await query<{ skipped: number }>(
    databaseUrl,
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
