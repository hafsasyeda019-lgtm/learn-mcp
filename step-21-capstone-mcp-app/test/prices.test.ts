// Prices are for managers only. A client asked for it in the discovery
// interview (CLIENT.md, answer 6): "the shop assistant should see quantities
// and availability, not purchase prices, profit or the stock value."
// Every tool a staff member can call is checked here, in both the structured
// result (what the screens draw) and the text (what the model reads).
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, authDb, callToolAs, connectUser, seedCompany, type Connected } from "./helpers";

let manager: Connected;
let staff: Connected;

beforeAll(async () => {
  manager = await connectUser({ name: "Price Manager" });
  await seedCompany(manager.orgId, "a");
  const s = await connectUser({ name: "Price Clerk" });
  await addMember(manager.orgId, s.userId, "member");
  const email = (await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(s.userId).first<{ email: string }>())!.email;
  staff = await connectUser({ existingEmail: email, companyName: "Price Manager's company" });
});

// Every price field anywhere in a result, with its value.
function priceFields(value: unknown, path = ""): { path: string; value: unknown }[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => priceFields(v, `${path}[${i}]`));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) => {
    const here = `${path}.${k}`;
    // "total" is a price on an order, but a count of products in a product list.
    const isPrice = ["unit_cost", "amount", "stock_value", "open_order_value"].includes(k) || (k === "total" && /po|orders/.test(path));
    return [...(isPrice ? [{ path: here, value: v }] : []), ...priceFields(v, here)];
  });
}

// A4-500 costs 1,150 and PO-3 totals 266,000 in the sample stockroom.
// (The text may say that prices are hidden, just never give one.)
const PRICE_TEXT = /1,?150|266,?000|stock value [A-Z]{3} \d|total \d|worth \d| x \d+ at \d/i;

const STAFF_CALLS: [string, Record<string, unknown>][] = [
  ["list_products", {}],
  ["show_stock", {}],
  ["open_reorder_form", {}],
  ["get_purchase_order", { po_ref: "PO-3" }],
  ["list_purchase_orders", { status: "all" }],
  ["show_inventory_dashboard", {}],
];

describe("staff never see prices", () => {
  for (const [tool, args] of STAFF_CALLS) {
    it(`${tool}: every price field is null and the text names no price`, async () => {
      const reply = await callToolAs(staff.token, tool, args);
      expect(reply.isError, reply.content?.[0]?.text).toBeFalsy();
      const fields = priceFields(reply.structuredContent);
      for (const f of fields) expect(f, f.path).toMatchObject({ value: null });
      expect(reply.content[0].text).not.toMatch(PRICE_TEXT);
    });
  }

  it("the dashboard leaves out stock value by supplier, and the reorder form hides its price column", async () => {
    expect((await callToolAs(staff.token, "show_inventory_dashboard", {})).structuredContent.value_by_supplier).toEqual([]);
    expect((await callToolAs(staff.token, "open_reorder_form", {})).structuredContent.show_prices).toBe(false);
  });

  it("an order a staff member creates comes back without prices", async () => {
    const reply = await callToolAs(staff.token, "create_purchase_order", { supplier: "Karachi Office Supply", items: [{ sku: "STAP-26", quantity: 1 }] });
    expect(reply.isError, reply.content?.[0]?.text).toBeFalsy();
    for (const f of priceFields(reply.structuredContent)) expect(f, f.path).toMatchObject({ value: null });
    expect(reply.content[0].text).not.toMatch(PRICE_TEXT);
  });
});

describe("managers still see every price", () => {
  it("unit costs, order totals and stock value are there", async () => {
    const products = (await callToolAs(manager.token, "list_products", { search: "A4-500" })).structuredContent.products;
    expect(products[0].unit_cost).toBe(1150);
    const po = (await callToolAs(manager.token, "get_purchase_order", { po_ref: "PO-3" })).structuredContent.po;
    expect(po.total).toBe(266000);
    expect(po.items[0].amount).toBeGreaterThan(0);
    const dash = (await callToolAs(manager.token, "show_inventory_dashboard", {})).structuredContent;
    expect(dash.kpis.stock_value).toBeGreaterThan(0);
    expect(dash.value_by_supplier.length).toBeGreaterThan(0);
    expect((await callToolAs(manager.token, "open_reorder_form", {})).structuredContent.show_prices).toBe(true);
  });
});
