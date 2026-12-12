// Step 09: the MCP Apps widgets.
//   - the six ui:// resources (step 14 adds the report progress screen, step 19 the dashboard, step 20 the plan) are listed and served as MCP Apps pages,
//     self-contained (no outside scripts, so the sandbox can show them)
//   - each widget tool names an existing widget in _meta.ui.resourceUri
//   - every widget tool still returns a text answer (apps without widgets)
//   - tenant isolation: the order form offers only the caller's company's
//     customers, and a widget's create_order call can't use another company's
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callToolAs, connectUser, makeEnterprise, rpcAs, seedCompany, type Connected } from "./helpers";

const MCP_APP_MIME = "text/html;profile=mcp-app";
const WIDGET_TOOLS: Record<string, string> = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  show_dashboard: "ui://stockroom/dashboard.html", // step 19
  get_my_plan: "ui://stockroom/plan.html", // step 20
};
// Step 14: the report progress screen belongs to generate_sales_report, which writes.
const REPORT_SCREEN = "ui://stockroom/task-status.html";

let a: Connected; // shared tier
let b: Connected; // enterprise tier
// A customer that exists ONLY in company A. Its name holds page code on
// purpose: the server returns it as plain data, the widget shows it as text.
const ONLY_A = { name: `Only-A Traders <img src=x onerror=alert(1)>`, email: `only-a-${crypto.randomUUID()}@example.com` };

beforeAll(async () => {
  a = await connectUser({ name: "Widget A" });
  b = await connectUser({ name: "Widget B" });
  await makeEnterprise(b.orgId);
  await seedCompany(a.orgId);
  await seedCompany(b.orgId, true);
  // Add A's own customer (as the owner, committed).
  const { Client } = await import("pg");
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Lahore')`, [a.orgId, ONLY_A.name, ONLY_A.email]);
  } finally {
    await client.end();
  }
});

describe("the widgets are served as MCP Apps resources", () => {
  it("lists the six ui:// pages with the MCP Apps mime type", async () => {
    const { result } = await rpcAs(a.token, "resources/list");
    const widgets = result.resources.filter((r: { uri: string }) => r.uri.startsWith("ui://"));
    expect(widgets.map((r: { uri: string }) => r.uri).sort()).toEqual([...Object.values(WIDGET_TOOLS), REPORT_SCREEN].sort());
    for (const w of widgets) expect(w.mimeType).toBe(MCP_APP_MIME);
  });

  it("serves each page whole: inline scripts only, nothing loaded from outside", async () => {
    for (const uri of [...Object.values(WIDGET_TOOLS), REPORT_SCREEN]) {
      const { result } = await rpcAs(a.token, "resources/read", { uri }, uri);
      const [page] = result.contents;
      expect(page.mimeType).toBe(MCP_APP_MIME);
      expect(page.text).toContain('<div id="root">');
      expect(page.text).toContain("<script");
      expect(page.text).not.toMatch(/<script[^>]+src=/);
      expect(page.text).not.toMatch(/<link[^>]+href="https?:/);
    }
  });

  it("links each widget tool to its page in _meta.ui.resourceUri", async () => {
    const { result } = await rpcAs(a.token, "tools/list");
    for (const [name, uri] of Object.entries(WIDGET_TOOLS)) {
      const tool = result.tools.find((t: { name: string }) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool._meta.ui.resourceUri).toBe(uri);
      expect(tool.annotations.readOnlyHint).toBe(true);
    }
    // Step 14: generate_sales_report (it writes: it starts a run) opens the same progress screen.
    const generate = result.tools.find((t: { name: string }) => t.name === "generate_sales_report");
    expect(generate._meta.ui.resourceUri).toBe(REPORT_SCREEN);
    // get_report_status has none, so the model checking progress doesn't stack up screens.
    expect(result.tools.find((t: { name: string }) => t.name === "get_report_status")._meta?.ui).toBeUndefined();
    // create_order writes, so it has no screen of its own: the form calls it.
    const create = result.tools.find((t: { name: string }) => t.name === "create_order");
    expect(create._meta?.ui).toBeUndefined();
  });
});

describe("every widget tool still answers in text", () => {
  it("list_orders, get_sales_summary and open_order_form return text and structured data", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["list_orders", { limit: 3 }],
      ["get_sales_summary", { group_by: "month" }],
      ["open_order_form", {}],
    ];
    for (const [name, args] of calls) {
      const result = await callToolAs(a.token, name, args);
      expect(result.isError, name).toBeFalsy();
      expect(result.content[0].type).toBe("text");
      expect(result.content[0].text.length).toBeGreaterThan(20);
      expect(result.structuredContent).toBeDefined();
    }
  });

  it("open_order_form passes the model's prefill to the form and saves nothing", async () => {
    const before = (await callToolAs(a.token, "get_sales_summary", { group_by: "month" })).structuredContent.totals.orders;
    const result = await callToolAs(a.token, "open_order_form", { customer: "Al-Noor Stationers", items: [{ product: "A5 Notebook", quantity: 5 }] });
    expect(result.structuredContent.prefill).toEqual({ customer: "Al-Noor Stationers", items: [{ product: "A5 Notebook", quantity: 5 }] });
    const after = (await callToolAs(a.token, "get_sales_summary", { group_by: "month" })).structuredContent.totals.orders;
    expect(after).toBe(before);
  });
});

describe("tenant isolation: a widget shows and changes only the caller's company", () => {
  it("A's order form offers A's own customer, returned as plain data", async () => {
    const { structuredContent } = await callToolAs(a.token, "open_order_form", {});
    expect(structuredContent.customers.map((c: { email: string }) => c.email)).toContain(ONLY_A.email);
    expect(structuredContent.customers.find((c: { email: string }) => c.email === ONLY_A.email).name).toBe(ONLY_A.name);
  });

  it("B's order form never offers A's customer", async () => {
    const { structuredContent } = await callToolAs(b.token, "open_order_form", {});
    expect(structuredContent.customers.length).toBeGreaterThan(0);
    expect(JSON.stringify(structuredContent)).not.toContain(ONLY_A.email);
    expect(JSON.stringify(structuredContent)).not.toContain("Only-A Traders");
  });

  it("B's form can't create an order for A's customer (the same call the widget makes)", async () => {
    const result = await callToolAs(b.token, "create_order", { customer: ONLY_A.email, items: [{ product: "A5 Notebook", quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("No customer called");
  });

  it("B's orders table never shows A's customer", async () => {
    const { structuredContent } = await callToolAs(b.token, "list_orders", { customer: "Only-A", limit: 25 });
    expect(structuredContent.orders).toEqual([]);
  });
});
