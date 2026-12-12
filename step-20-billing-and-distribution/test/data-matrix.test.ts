// The data matrix (book lesson 19.12): act as one company against every table
// and every tool, and find nothing of another company's.
//
// Company A has the demo sales; company B has one shop of its own and nothing
// else. Each tool is called as A (it must see its own rows, the positive
// control) and as B (it must see none of A's). Then the same at table level,
// straight in SQL as the connector role.
//
// What it catches (see NOTES.md): a policy whose WITH CHECK lets any company's
// row in, a table without a policy, and a query run outside forTenant (A then
// sees nothing of its own). What it can't catch: a tool query that forgets
// WHERE org_id, because row-level security still hides the rows. That is
// test/query-check.test.ts's job.
import { beforeAll, describe, expect, it } from "vitest";
import { BUSINESS_TABLES, callToolAs, connectUser, loadPolicies, seedCompany, sqlAs, type Connected } from "./helpers";

let a: Connected;
let b: Connected;
// A name only company A has. If it shows up anywhere in B's results, it leaked.
const A_ONLY = "Al-Noor Traders";

beforeAll(async () => {
  a = await connectUser({ name: "Matrix A" });
  b = await connectUser({ name: "Matrix B" });
  await seedCompany(a.orgId);
  await loadPolicies(a.orgId, "company-a"); // step 08: policies and product embeddings
});

// Every tool and every choice it offers, as [tool, arguments].
const READ_CALLS: [string, Record<string, unknown>][] = [
  ["describe_schema", {}],
  ...["average_order_value", "orders_per_customer", "products_never_sold", "inactive_customers", "price_changes"].map(
    (question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 50 }],
  ),
  ...["cities_per_customer", "revenue_by_city", "revenue_by_category", "total_revenue"].map(
    (comparison): [string, Record<string, unknown>] => ["compare_designs", { comparison }],
  ),
  ["list_orders", { limit: 25 }],
  ["list_orders", { customer: "noor" }],
  ["get_sales_summary", { group_by: "month" }],
  ["get_sales_summary", { group_by: "product" }],
  ["get_sales_summary", { group_by: "customer" }],
  ["get_sales_summary", { group_by: "category" }],
  ["get_sales_summary", { group_by: "city" }],
  // Step 19: every kind of panel (at most six in one call).
  ["show_dashboard", { title: "Matrix 1", panels: ["kpi", "forecast", "orders_table", "inactive_customers", "unsold_products", "order_form"].map((kind) => ({ kind, limit: 24 })) }],
  ["show_dashboard", { title: "Matrix 2", panels: [...["month", "product", "customer"].map((group_by) => ({ kind: "chart", group_by })), { kind: "draft" }, { kind: "import_status" }, { kind: "report_status" }] }],
  // Step 08: search by meaning. B has no policies, so it must abstain, never see A's.
  ["search_sales_policy", { question: "Can I give a new customer a discount?" }],
  ["find_products", { need: "something to fasten papers together" }],
];

describe("data matrix: every tool", () => {
  it.each(READ_CALLS)("%s %j: B sees none of A's rows", async (tool, args) => {
    const reply = await callToolAs(b.token, tool, args);
    expect(JSON.stringify(reply)).not.toContain(A_ONLY);
    const rows = reply.structuredContent?.rows ?? reply.structuredContent?.orders ?? [];
    // orders_per_customer and the totals row always answer, with zeros.
    for (const row of rows) for (const v of Object.values(row)) if (typeof v === "number") expect(v).toBe(0);
  });

  it("A sees its own rows (so the tools aren't just empty for everyone)", async () => {
    const orders = await callToolAs(a.token, "list_orders", { customer: "noor" });
    expect(orders.structuredContent.orders.length).toBeGreaterThan(0);
    const summary = await callToolAs(a.token, "get_sales_summary", { group_by: "customer" });
    expect(summary.structuredContent.totals.orders).toBe(245);
    const compare = await callToolAs(a.token, "compare_designs", { comparison: "total_revenue" });
    expect(compare.structuredContent.normalized[0].revenue).toBe(5427.15);
  });

  it("create_order: B can't order for A's customer, and 'not found' reads the same as for a shop that doesn't exist", async () => {
    const items = [{ product: "A5 Notebook", quantity: 1 }];
    const theirs = await callToolAs(b.token, "create_order", { customer: A_ONLY, items });
    const nobody = await callToolAs(b.token, "create_order", { customer: "Nobody At All", items });
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0].text.replace(A_ONLY, "X")).toBe(nobody.content[0].text.replace("Nobody At All", "X"));
  });
});

describe("data matrix: every table, in SQL as the connector role", () => {
  it.each(BUSINESS_TABLES)("%s: B reads none of A's rows, even asking for them by org_id", async (table) => {
    const rows = await sqlAs<{ n: number }>("app", `SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [a.orgId], b.orgId);
    expect(rows[0].n).toBe(0);
  });

  it.each(BUSINESS_TABLES)("%s: A reads its own rows", async (table) => {
    const rows = await sqlAs<{ n: number }>("app", `SELECT count(*)::int AS n FROM ${table}`, [], a.orgId);
    expect(rows[0].n).toBeGreaterThan(0);
  });

  it.each(BUSINESS_TABLES)("%s: with no company set, nothing at all (fails closed)", async (table) => {
    const rows = await sqlAs<{ n: number }>("app", `SELECT count(*)::int AS n FROM ${table}`);
    expect(rows[0].n).toBe(0);
  });

  it("B can't write a row for A (WITH CHECK)", async () => {
    await expect(
      sqlAs("app", `INSERT INTO categories (org_id, name) VALUES ($1, 'Smuggled')`, [a.orgId], b.orgId),
    ).rejects.toThrow(/row-level security/);
    await expect(
      sqlAs("app", `INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'X', 'x@x.com', 'Y')`, [a.orgId], b.orgId),
    ).rejects.toThrow(/row-level security/);
  });

  it("B can't change or delete A's rows (USING hides them, so nothing is touched)", async () => {
    const updated = await sqlAs("app", `UPDATE customers SET city = 'Moved' WHERE org_id = $1 RETURNING 1`, [a.orgId], b.orgId);
    expect(updated).toHaveLength(0);
    const deleted = await sqlAs("app", `DELETE FROM order_items WHERE org_id = $1 RETURNING 1`, [a.orgId], b.orgId);
    expect(deleted).toHaveLength(0);
  });
});
