// The stock and catalog tools, through /mcp, against the Neon main branch.
// One company with Al-Noor's sample stockroom (db/seed.ts, set "a"):
//   A4-500  25 on hand, reorder at 40  -> low  (and on order in PO-3)
//   ENV-DL   0 on hand                 -> out
//   STAP-PIN 18, reorder at 30         -> low
//   PEN-BL    9, reorder at 15         -> low
// and PO-1 received, PO-2 sent and late, PO-3 waiting for a manager.
// Staff (role "member") can read, sell and receive; only managers count,
// adjust and change the catalog.
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, authDb, callToolAs, connectUser, seedCompany, sqlAs, type Connected } from "./helpers";

let manager: Connected;
let staff: Connected;

const stockOf = async (c: Connected, sku: string): Promise<number> => {
  const { products } = (await callToolAs(c.token, "list_products", { search: sku })).structuredContent;
  return products.find((p: any) => p.sku === sku).on_hand;
};

beforeAll(async () => {
  manager = await connectUser({ name: "Stock Manager" });
  await seedCompany(manager.orgId, "a");
  const s = await connectUser({ name: "Stock Clerk" });
  await addMember(manager.orgId, s.userId, "member");
  const email = (await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(s.userId).first<{ email: string }>())!.email;
  staff = await connectUser({ existingEmail: email, companyName: "Stock Manager's company" });
});

describe("seeing stock", () => {
  it("list_products shows stock and status, most urgent first", async () => {
    const { products, total } = (await callToolAs(staff.token, "list_products", {})).structuredContent;
    expect(total).toBe(8);
    expect(products[0]).toMatchObject({ sku: "ENV-DL", on_hand: 0, status: "out" });
    expect(products.find((p: any) => p.sku === "A4-500")).toMatchObject({ on_hand: 25, status: "low", supplier: "Paper House" });
  });

  it("filters by status, search and supplier", async () => {
    const low = (await callToolAs(staff.token, "list_products", { status: "needs_reorder" })).structuredContent.products.map((p: any) => p.sku).sort();
    expect(low).toEqual(["A4-500", "ENV-DL", "PEN-BL", "STAP-PIN"]);
    const out = (await callToolAs(staff.token, "list_products", { status: "out" })).structuredContent.products;
    expect(out.map((p: any) => p.sku)).toEqual(["ENV-DL"]);
    const shown = (await callToolAs(staff.token, "show_stock", { supplier: "Lahore" })).structuredContent;
    expect(shown.products.map((p: any) => p.sku).sort()).toEqual(["MRK-WB", "PEN-BL"]);
    expect(shown.filter).toContain("Lahore");
  });

  it("show_stock points at the stock table screen", async () => {
    const reply = await callToolAs(staff.token, "show_stock", { status: "needs_reorder" });
    expect(reply.isError).toBeFalsy();
    expect(reply.content[0].text).toMatch(/4 at or below the reorder level/);
  });
});

describe("moving stock", () => {
  it("staff record a sale: stock goes down and the reply says it is now low", async () => {
    const before = await stockOf(staff, "FILE-BX"); // 39, reorder at 20
    const reply = await callToolAs(staff.token, "record_stock_movement", { sku: "file-bx", kind: "issued", quantity: 20, reason: "Sold to a school" });
    expect(reply.isError).toBeFalsy();
    expect(reply.structuredContent.movement).toMatchObject({ sku: "FILE-BX", change: -20, on_hand_before: before, on_hand: before - 20, status: "low" });
    expect(reply.content[0].text).toContain("open_reorder_form");
  });

  it("stock never goes below zero", async () => {
    const reply = await callToolAs(staff.token, "record_stock_movement", { sku: "PEN-BL", kind: "issued", quantity: 10 });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(/Only 9/);
    expect(await stockOf(staff, "PEN-BL")).toBe(9);
  });

  it("two sales at the same moment are both counted (no lost update)", async () => {
    const before = await stockOf(staff, "A5-NB");
    const [x, y] = await Promise.all([
      callToolAs(staff.token, "record_stock_movement", { sku: "A5-NB", kind: "issued", quantity: 3 }),
      callToolAs(manager.token, "record_stock_movement", { sku: "A5-NB", kind: "issued", quantity: 4 }),
    ]);
    expect(x.isError).toBeFalsy();
    expect(y.isError).toBeFalsy();
    expect(await stockOf(staff, "A5-NB")).toBe(before - 7);
  });

  it("a count sets the stock to the number counted; only managers may count or adjust", async () => {
    const refused = await callToolAs(staff.token, "record_stock_movement", { sku: "MRK-WB", kind: "counted", quantity: 30 });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("403");
    const counted = await callToolAs(manager.token, "record_stock_movement", { sku: "MRK-WB", kind: "counted", quantity: 30 });
    expect(counted.structuredContent.movement).toMatchObject({ on_hand: 30 });
    const adjusted = await callToolAs(manager.token, "record_stock_movement", { sku: "MRK-WB", kind: "adjusted", quantity: -2, reason: "Two dried out" });
    expect(adjusted.structuredContent.movement).toMatchObject({ change: -2, on_hand: 28 });
  });

  it("every movement is kept, with who made it (append-only)", async () => {
    const rows = await sqlAs<{ created_by: string; kind: string }>(
      "owner",
      `SELECT m.created_by, m.kind FROM stock_movements m JOIN products p USING (org_id, product_id) WHERE m.org_id = $1 AND p.sku = 'MRK-WB' ORDER BY m.movement_id`,
      [manager.orgId],
    );
    expect(rows.slice(-2)).toEqual([
      { created_by: manager.userId, kind: "counted" },
      { created_by: manager.userId, kind: "adjusted" },
    ]);
    await expect(sqlAs("app", `UPDATE stock_movements SET qty_change = 0`, [], manager.orgId)).rejects.toThrow(/permission denied/);
    await expect(sqlAs("app", `DELETE FROM stock_movements`, [], manager.orgId)).rejects.toThrow(/permission denied/);
  });

  it("an unknown SKU is a clear, recoverable error", async () => {
    const reply = await callToolAs(staff.token, "record_stock_movement", { sku: "NOPE-1", kind: "issued", quantity: 1 });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("list_products");
  });
});

describe("the catalog (managers)", () => {
  it("a manager adds a supplier and a product; it starts with no stock", async () => {
    expect((await callToolAs(manager.token, "add_supplier", { name: "Sindh Ink Works", lead_time_days: 2, terms: "Net 7" })).isError).toBeFalsy();
    const added = await callToolAs(manager.token, "add_product", {
      sku: "INK-BLK",
      name: "Printer Ink Black",
      unit: "bottle",
      unit_cost: 800,
      reorder_level: 5,
      reorder_qty: 12,
      supplier: "Sindh Ink Works",
    });
    expect(added.isError).toBeFalsy();
    expect(await stockOf(manager, "INK-BLK")).toBe(0);
    const again = await callToolAs(manager.token, "add_product", { sku: "INK-BLK", name: "Again", unit_cost: 1, reorder_level: 1, reorder_qty: 1 });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain("already exists");
  });

  it("update_product changes only what it is given", async () => {
    const reply = await callToolAs(manager.token, "update_product", { sku: "INK-BLK", reorder_level: 8 });
    expect(reply.structuredContent.product).toMatchObject({ sku: "INK-BLK", reorder_level: 8, reorder_qty: 12, unit_cost: 800 });
  });

  it("staff can read the catalog but not change it", async () => {
    expect((await callToolAs(staff.token, "list_suppliers", {})).structuredContent.suppliers.length).toBe(4);
    for (const [tool, args] of [
      ["add_supplier", { name: "Staff Supplier" }],
      ["add_product", { sku: "STAFF-1", name: "x", unit_cost: 1, reorder_level: 1, reorder_qty: 1 }],
      ["update_product", { sku: "A4-500", unit_cost: 1 }],
    ] as const) {
      const reply = await callToolAs(staff.token, tool, args);
      expect(reply.isError, tool).toBe(true);
      expect(reply.content[0].text, tool).toContain("403");
    }
  });
});

describe("reordering and the dashboard", () => {
  it("the reorder form suggests what is low, not what is already on order, grouped by supplier", async () => {
    const form = (await callToolAs(staff.token, "open_reorder_form", {})).structuredContent;
    const bySupplier = Object.fromEntries(form.suggestions.map((g: any) => [g.supplier, g.items.map((i: any) => i.sku).sort()]));
    expect(bySupplier["Paper House"]).toEqual(["ENV-DL"]); // A4-500 is on PO-3 already
    expect(bySupplier["Lahore Pens & Co"]).toEqual(["PEN-BL"]);
    expect(bySupplier["Karachi Office Supply"]).toEqual(["FILE-BX", "STAP-PIN"]); // FILE-BX went low above
    expect(form.currency).toBe("PKR");
    const chosen = (await callToolAs(staff.token, "open_reorder_form", { supplier: "lahore pens & co" })).structuredContent;
    expect(chosen.selected).toBe("Lahore Pens & Co");
  });

  it("the dashboard adds it all up", async () => {
    const d = (await callToolAs(staff.token, "show_inventory_dashboard", {})).structuredContent;
    expect(d.kpis).toMatchObject({ products: 9, waiting_for_approval: 1, late_deliveries: 1, open_orders: 2 });
    expect(d.kpis.out).toBe(2); // ENV-DL and the new INK-BLK
    expect(d.kpis.stock_value).toBeNull(); // staff: prices are for managers only (prices.ts)
    expect((await callToolAs(manager.token, "show_inventory_dashboard", {})).structuredContent.kpis.stock_value).toBeGreaterThan(0);
    expect(d.needs_reorder[0].status).toBe("out");
    expect(d.open_orders.find((o: any) => o.po_ref === "PO-2")).toMatchObject({ status: "sent", late: true });
    expect(d.currency).toBe("PKR");
  });
});
