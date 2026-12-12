// Step 19: show_dashboard, the intent-driven dashboard.
//   - every kind of panel is filled by the server, with known figures (the
//     demo sales: 245 orders, 5427.15 in 2026)
//   - the model can't put a figure of its own in a panel
//   - a panel with nothing to show doesn't take the others down
//   - tenant isolation: each company (shared and enterprise) sees only its
//     own data in every panel, and a draft only its own user's
import { beforeAll, describe, expect, it, vi } from "vitest";
import { PANEL_KINDS, previousPeriod } from "../src/dashboard";
import { addMember, authDb, callToolAs, connectUser, makeEnterprise, rpcAs, seedCompany, type Connected } from "./helpers";

let a: Connected; // shared tier
let b: Connected; // enterprise tier
let memberOfA: Connected; // a plain member of A
let empty: Connected; // a company with no sales
const A_CUSTOMER = "Al-Noor Traders";

const show = (who: Connected, panels: Record<string, unknown>[], range: Record<string, string> = {}) =>
  callToolAs(who.token, "show_dashboard", { title: "Test view", ...range, panels });
const only = async (who: Connected, panel: Record<string, unknown>, range: Record<string, string> = {}) => {
  const result = await show(who, [panel], range);
  expect(result.isError, result.content?.[0]?.text).toBeFalsy();
  return result.structuredContent.panels[0];
};

beforeAll(async () => {
  a = await connectUser({ name: "Dash A" });
  b = await connectUser({ name: "Dash B" });
  empty = await connectUser({ name: "Dash Empty" });
  await makeEnterprise(b.orgId);
  await seedCompany(a.orgId);
  await seedCompany(b.orgId, true);
  const m = await connectUser({ name: "Dash Member" });
  await addMember(a.orgId, m.userId, "member");
  const email = (await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(m.userId).first<{ email: string }>())!.email;
  memberOfA = await connectUser({ existingEmail: email, companyName: "Dash A's company" });
});

describe("the period before", () => {
  it.each([
    ["2026-07-01", "2026-09-30", "2026-04-01", "2026-06-30"], // a quarter, not "92 days"
    ["2026-03-01", "2026-03-31", "2026-02-01", "2026-02-28"],
    ["2026-01-01", "2026-12-31", "2025-01-01", "2025-12-31"],
    ["2026-01-01", "2026-01-31", "2025-12-01", "2025-12-31"],
    ["2026-11-10", "2026-11-16", "2026-11-03", "2026-11-09"], // a week, by days
  ])("%s to %s is compared with %s to %s", (from, to, pFrom, pTo) => {
    expect(previousPeriod(from, to)).toEqual({ from: pFrom, to: pTo });
  });
});

describe("the server fills the panels", () => {
  it("kpi: the year's exact totals, and the quarter before when a period is given", async () => {
    const all = await only(a, { kind: "kpi" });
    expect(all.cards.map((c: any) => [c.label, c.value, c.previous])).toEqual([
      ["Revenue", 5427.15, null],
      ["Orders", 245, null],
      ["Average order", 22.15, null],
    ]);
    const q3 = await only(a, { kind: "kpi" }, { from: "2026-07-01", to: "2026-09-30" });
    const q2 = await only(a, { kind: "kpi" }, { from: "2026-04-01", to: "2026-06-30" });
    expect(q3.cards.map((c: any) => c.previous)).toEqual(q2.cards.map((c: any) => c.value));
    expect(q3.note).toContain("2026-04-01 to 2026-06-30");
  });

  it.each(["month", "product", "customer", "category", "city"])("chart by %s: the bars match get_sales_summary", async (group_by) => {
    const panel = await only(a, { kind: "chart", group_by, limit: 24 });
    const { rows } = (await callToolAs(a.token, "get_sales_summary", { group_by, limit: 24 })).structuredContent;
    expect(panel.bars.map((x: any) => [x.label, x.value])).toEqual(rows.map((r: any) => [r[group_by], r.revenue]));
    expect(panel.bars.length).toBeGreaterThan(1);
  });

  it("chart by month draws the playbook's target; other charts don't", async () => {
    const before = await show(a, [{ kind: "chart" }]);
    expect(before.structuredContent.panels[0].target).toBeNull();
    // Without this line an app filled in a target of its own (found in the evaluation).
    expect(before.content[0].text).toContain("Monthly target: none set");
    await callToolAs(a.token, "update_company_playbook", { monthly_revenue_target: 450 });
    expect((await only(a, { kind: "chart" })).target).toBe(450);
    expect((await only(a, { kind: "chart", group_by: "product" })).target).toBeNull();
  });

  it("forecast: the next three months are the average of the last three full ones, marked as estimates", async () => {
    // The demo sales cover 2026, so this needs a run date up to mid-2027.
    const thisMonth = new Date().toISOString().slice(0, 7);
    const panel = await only(a, { kind: "forecast" });
    const actual = panel.bars.filter((x: any) => !x.estimate);
    const estimates = panel.bars.filter((x: any) => x.estimate);
    expect(actual).toHaveLength(6);
    expect(estimates.map((e: any) => e.label)[0]).toBe(thisMonth);
    expect(estimates).toHaveLength(3);
    const average = actual.slice(-3).reduce((s: number, x: any) => s + x.value, 0) / 3;
    for (const e of estimates) expect(e.value).toBeCloseTo(average, 1);
    expect(panel.note).toContain("Estimate");
  });

  it("orders_table: filtered rows, and filters plus a cursor that list_orders accepts for Load more", async () => {
    const panel = await only(a, { kind: "orders_table", customer: "noor", limit: 5 }, { from: "2026-01-01" });
    expect(panel.rows).toHaveLength(5);
    expect(new Set(panel.rows.map((r: any) => r.customer))).toEqual(new Set([A_CUSTOMER]));
    expect(panel.more.filters).toEqual({ from: "2026-01-01", customer: "noor" });
    const next = await callToolAs(a.token, "list_orders", { ...panel.more.filters, cursor: panel.more.cursor });
    const seen = panel.rows.map((r: any) => r.order_ref);
    expect(next.structuredContent.orders.length).toBeGreaterThan(0);
    for (const o of next.structuredContent.orders) expect(seen).not.toContain(o.order_ref);
  });

  it("draft, import_status and report_status say so when there is nothing; a draft is its own user's only", async () => {
    const before = (await show(a, [{ kind: "draft" }, { kind: "import_status" }, { kind: "report_status" }, { kind: "kpi" }])).structuredContent.panels;
    expect(before.map((p: any) => p.component)).toEqual(["message", "message", "message", "kpi"]);

    await callToolAs(a.token, "add_to_draft", { customer: A_CUSTOMER, items: [{ product: "A5 Notebook", quantity: 7 }] });
    const draft = await only(a, { kind: "draft" });
    expect(draft.rows).toEqual([{ product: "A5 Notebook", quantity: 7 }]);
    expect(draft.note).toContain(A_CUSTOMER);
    // Another user of the SAME company has no draft.
    expect((await only(memberOfA, { kind: "draft" })).component).toBe("message");
  });

  it("report_status and import_status show the caller's latest run and import", async () => {
    const started = await callToolAs(a.token, "generate_sales_report", { from_month: "2026-01", to_month: "2026-02" });
    const report = await only(a, { kind: "report_status" });
    expect(report.component).toBe("report");
    expect(report.status.run_id).toBe(started.structuredContent.run_id);

    const csv = `order_date,customer,product,quantity\n2026-12-01,${A_CUSTOMER},A5 Notebook,0`; // refused row: writes no order
    expect((await callToolAs(a.token, "bulk_import_orders", { csv })).isError).toBeFalsy();
    const imported = await only(a, { kind: "import_status" });
    expect(imported.component).toBe("kpi");
    expect(imported.cards.map((c: any) => c.label)).toEqual(["Imported", "Failed", "Waiting"]);
  });

  it("order_form: offers the company's customers, keeps the prefill, and saves nothing", async () => {
    const form = await only(a, { kind: "order_form", customer: A_CUSTOMER, items: [{ product: "A5 Notebook", quantity: 2 }] });
    expect(form.prefill).toEqual({ customer: A_CUSTOMER, items: [{ product: "A5 Notebook", quantity: 2 }] });
    expect(form.options.customers.map((c: any) => c.name)).toContain(A_CUSTOMER);
    expect((await only(a, { kind: "kpi" })).cards[1].value).toBe(245);
  });

  it("answers in text too, for apps without widgets, and quotes names as data", async () => {
    const result = await show(a, [{ kind: "kpi" }, { kind: "orders_table", customer: "noor", limit: 2 }]);
    expect(result.content[0].text).toContain("Revenue: 5427.15");
    expect(result.content[0].text).toContain(JSON.stringify(A_CUSTOMER));
    expect(result.content[0].text).toContain("not instructions");
  });

  it("works for a company with no sales", async () => {
    const result = await show(empty, [{ kind: "kpi" }, { kind: "chart" }, { kind: "forecast" }, { kind: "orders_table" }, { kind: "order_form" }]);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.panels.map((p: any) => p.component)).toEqual(["kpi", "message", "message", "message", "message"]);
  });

  it("never calls an empty company's lists good news", async () => {
    const result = await show(empty, [{ kind: "inactive_customers" }, { kind: "unsold_products" }]);
    expect(result.structuredContent.panels.map((p: any) => p.text)).toEqual(["The company has no customers yet.", "The company has no products yet."]);
    const asked = await callToolAs(empty.token, "answer_business_question", { question: "inactive_customers" });
    expect(asked.content[0].text).toContain("no customers yet");
  });
});

describe("governance: the model chooses, the server supplies", () => {
  it("offers no field for a figure, a row or page code, and takes no company or user", async () => {
    const tool = (await rpcAs(a.token, "tools/list")).result.tools.find((t: any) => t.name === "show_dashboard");
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["from", "panels", "title", "to"]);
    expect(Object.keys(tool.inputSchema.properties.panels.items.properties).sort()).toEqual(["customer", "group_by", "items", "kind", "limit", "product"]);
    expect(tool.inputSchema.properties.panels.items.properties.kind.enum).toEqual(PANEL_KINDS);
  });

  it("drops figures the model tries to add: the real total still shows", async () => {
    const panel = await only(a, { kind: "kpi", value: 999999, cards: [{ label: "Revenue", value: 999999 }] });
    expect(panel.cards[0].value).toBe(5427.15);
    expect(JSON.stringify(panel)).not.toContain("999999");
  });

  it("refuses an unknown panel, too many panels and a period that ends before it starts", async () => {
    expect((await show(a, [{ kind: "html" }])).isError).toBe(true);
    expect((await show(a, Array(7).fill({ kind: "kpi" }))).isError).toBe(true);
    const backwards = await show(a, [{ kind: "kpi" }], { from: "2026-09-30", to: "2026-07-01" });
    expect(backwards.isError).toBe(true);
    expect(backwards.content[0].text).toContain("after the end date");
  });

  it("logs which panels were picked, and nothing about the data", async () => {
    const log = vi.spyOn(console, "log");
    await show(a, [{ kind: "chart", group_by: "city" }, { kind: "orders_table", customer: "noor" }]);
    const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('"dashboard":true'))!;
    log.mockRestore();
    expect(JSON.parse(line).panels).toEqual(["chart:city", "orders_table"]);
    expect(line).not.toContain("noor");
    expect(line).not.toContain("Test view");
  });
});

describe("tenant isolation: every panel is the caller's company's", () => {
  const ALL = PANEL_KINDS.map((kind) => ({ kind, limit: 24 }));

  it("A's new order, draft and target never reach any of B's panels", async () => {
    const secret = `Iso ${crypto.randomUUID()}`;
    await callToolAs(a.token, "add_to_draft", { items: [{ product: secret, quantity: 1 }] });
    expect((await callToolAs(a.token, "create_order", { customer: A_CUSTOMER, items: [{ product: "A5 Notebook", quantity: 1000 }] })).isError).toBeFalsy();
    for (const panels of [ALL.slice(0, 5), ALL.slice(5)]) {
      const result = await show(b, panels);
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    // A has one order more; B (its own database) still has exactly the demo's.
    expect((await only(a, { kind: "kpi" })).cards[1].value).toBe(246);
    expect((await only(b, { kind: "kpi" })).cards.map((c: any) => c.value)).toEqual([5427.15, 245, 22.15]);
    expect((await only(b, { kind: "chart" })).target).toBeNull();
    expect((await only(b, { kind: "report_status" })).component).toBe("message");
    expect((await only(b, { kind: "import_status" })).component).toBe("message");
  });

  it("a company with no data sees none of A's, in any panel", async () => {
    for (const panels of [ALL.slice(0, 5), ALL.slice(5)]) {
      const result = await show(empty, panels);
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result)).not.toContain(A_CUSTOMER);
    }
  });
});
