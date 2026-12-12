// The step 05 sales tools, against a real Postgres (the dev (main) branch),
// now through Hyperdrive as the connector role, under row-level security.
// Each test company gets its own copy of the demo sales, so the numbers are
// known: 245 orders, 489 order lines, 5427.15 in total.
import { beforeAll, describe, expect, it } from "vitest";
import { callToolAs, connectUser, rpcAs, seedCompany, type Connected } from "./helpers";

let seeded: Connected; // a company with the demo sales
let empty: Connected; // a company with no sales at all

beforeAll(async () => {
  seeded = await connectUser({ name: "Seeded Owner" });
  empty = await connectUser({ name: "Empty Owner" });
  await seedCompany(seeded.orgId);
});

describe("tool list", () => {
  it("offers the sales and company tools, and only the expected ones write", async () => {
    const { result } = await rpcAs(seeded.token, "tools/list");
    const names = result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "cancel_sales_report",
      "clear_draft",
      "compare_designs",
      "confirm_sales_report",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_playbook",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_order",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "show_dashboard",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);
    // Sixteen tools write (step 20 adds upgrade_plan, step 08 add_policy_document, step 10 update_company_playbook, step 11 the
    // three draft writers, step 12 bulk_import_orders, step 13 start_sales_report and approve_report, step 14
    // generate_sales_report, confirm_sales_report and cancel_sales_report);
    // every other tool is read-only, including step 09's open_order_form (the form's create_order call
    // does the writing), step 11's view_draft, step 12's get_import_status, step 13's get_report_status and
    // step 15's list_recent_events.
    const writers = [
      "add_policy_document", "add_to_draft", "approve_report", "bulk_import_orders", "cancel_sales_report", "clear_draft", "confirm_sales_report",
      "create_order", "generate_sales_report", "invite_member",
      "remove_member", "start_sales_report", "submit_draft", "update_company_playbook", "update_company_settings",
      "upgrade_plan",
    ];
    for (const tool of result.tools) expect(tool.annotations.readOnlyHint, tool.name).toBe(!writers.includes(tool.name));
    const create = result.tools.find((t: any) => t.name === "create_order");
    expect(create.annotations).toMatchObject({ destructiveHint: false, idempotentHint: false });
  });

  it("never accepts SQL: the question is an enum, and there is no free-text field", async () => {
    const { result } = await rpcAs(seeded.token, "tools/list");
    const ask = result.tools.find((t: any) => t.name === "answer_business_question");
    expect(Object.keys(ask.inputSchema.properties).sort()).toEqual(["from", "limit", "question", "to"]);
    expect(ask.inputSchema.properties.question.enum).toHaveLength(5);
  });
});

describe("describe_schema", () => {
  it("returns the five tables, with the company in every primary key", async () => {
    const { structuredContent } = await callToolAs(seeded.token, "describe_schema", {});
    const tables = structuredContent.tables;
    expect(tables.map((t: any) => t.name)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    for (const t of tables) expect(t.primaryKey).toMatch(/^\(org_id, /);
    const items = tables.find((t: any) => t.name === "order_items");
    expect(items.foreignKeys).toHaveLength(2);
    expect(items.columns.map((c: any) => c.name)).toContain("unit_price");
    // No sample rows: the design only.
    expect(JSON.stringify(structuredContent)).not.toContain("Al-Noor");
  });
});

describe("answer_business_question", () => {
  const ask = (args: Record<string, unknown>, who: Connected = seeded) => callToolAs(who.token, "answer_business_question", args);

  it("adds up the year exactly: 245 orders, 5427.15", async () => {
    const { structuredContent } = await ask({ question: "average_order_value" });
    expect(structuredContent.rows).toEqual([{ orders: 245, revenue: 5427.15, average_order_value: 22.15 }]);
  });

  it("gives one row per month, January to December", async () => {
    const { structuredContent } = await callToolAs(seeded.token, "get_sales_summary", { group_by: "month" });
    expect(structuredContent.rows.map((r: any) => r.month)).toEqual(
      Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`),
    );
  });

  it("limits to a date range, and refuses a range that ends before it starts", async () => {
    const nov = await ask({ question: "average_order_value", from: "2026-11-01", to: "2026-11-30" });
    expect(nov.structuredContent.rows[0].orders).toBeGreaterThan(0);
    expect(nov.structuredContent.rows[0].orders).toBeLessThan(245);
    const bad = await ask({ question: "inactive_customers", from: "2026-12-01", to: "2026-01-01" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("after the end date");
  });

  it("shows the price kept on purpose: the A5 Notebook sold at two prices", async () => {
    const { structuredContent } = await ask({ question: "price_changes" });
    expect(structuredContent.rows).toEqual([
      expect.objectContaining({ product: "A5 Notebook", list_price_today: 3.85, lowest_price_paid: 3.5, highest_price_paid: 3.85 }),
    ]);
  });

  it("puts Al-Noor Traders in one city only", async () => {
    const { structuredContent } = await callToolAs(seeded.token, "get_sales_summary", { group_by: "customer", limit: 24 });
    const alNoor = structuredContent.rows.filter((r: any) => r.customer === "Al-Noor Traders");
    expect(alNoor).toEqual([expect.objectContaining({ city: "Karachi", orders: 34 })]);
  });

  it("rejects a question that isn't on the list", async () => {
    const reply = await rpcAs(seeded.token, "tools/call", { name: "answer_business_question", arguments: { question: "DROP TABLE orders" } }, "answer_business_question");
    expect(reply.error ?? reply.result.isError).toBeTruthy();
  });
});

describe("compare_designs", () => {
  it("finds Al-Noor's two cities in the flat sheet, one in the normalized tables", async () => {
    const { structuredContent } = await callToolAs(seeded.token, "compare_designs", { comparison: "cities_per_customer" });
    expect(structuredContent.differences).toEqual([
      "Al-Noor Traders: flat sheet says Hyderabad, Karachi, normalized tables say Karachi",
    ]);
  });

  it("shows the flat sheet can't add up rows that hold lists", async () => {
    const { structuredContent } = await callToolAs(seeded.token, "compare_designs", { comparison: "total_revenue" });
    expect(structuredContent.flatRowsSkipped).toBe(3);
    expect(structuredContent.normalized).toEqual([{ measure: "total", revenue: 5427.15 }]);
    expect(structuredContent.flat[0].revenue).toBeLessThan(5427.15);
  });
});

describe("tenant isolation", () => {
  it("shows a company only its own sales: an empty company sees nothing of the seeded one", async () => {
    const best = await callToolAs(empty.token, "get_sales_summary", { group_by: "customer" });
    expect(best.structuredContent.rows).toEqual([]);
    expect(best.content[0].text).toContain("no sales data yet");

    const avg = await callToolAs(empty.token, "answer_business_question", { question: "average_order_value" });
    expect(avg.structuredContent.rows[0].orders).toBe(0);

    const compare = await callToolAs(empty.token, "compare_designs", { comparison: "cities_per_customer" });
    expect(compare.isError).toBe(true);
  });
});
