// Step 06's new tools: list_orders (pagination), get_sales_summary and
// create_order (one transaction). Each test company gets its own copy of the
// demo sales: 245 orders, 5427.15 in total.
import { beforeAll, describe, expect, it } from "vitest";
import { callToolAs, connectUser, seedCompany, sqlAs, type Connected } from "./helpers";

let seeded: Connected;

beforeAll(async () => {
  seeded = await connectUser({ name: "Orders Owner" });
  await seedCompany(seeded.orgId);
});

const call = (name: string, args: Record<string, unknown>) => callToolAs(seeded.token, name, args);

describe("list_orders", () => {
  it("pages through every order exactly once, newest first", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const { structuredContent } = await call("list_orders", { limit: 25, ...(cursor ? { cursor } : {}) });
      seen.push(...structuredContent.orders.map((o: any) => o.order_ref));
      cursor = structuredContent.nextCursor ?? undefined;
      pages++;
    } while (cursor && pages < 20);
    expect(seen).toHaveLength(245);
    expect(new Set(seen).size).toBe(245);
  });

  it("filters by customer and date, and keeps each page small", async () => {
    const { structuredContent } = await call("list_orders", { customer: "noor", from: "2026-11-01", to: "2026-11-30", limit: 5 });
    expect(structuredContent.orders.length).toBeGreaterThan(0);
    expect(structuredContent.orders.length).toBeLessThanOrEqual(5);
    for (const o of structuredContent.orders) {
      expect(o.customer).toBe("Al-Noor Traders");
      expect(o.order_date >= "2026-11-01" && o.order_date <= "2026-11-30").toBe(true);
    }
  });

  it("treats % in a filter as a literal character, and refuses a broken cursor", async () => {
    const wild = await call("list_orders", { customer: "%" });
    expect(wild.structuredContent.orders).toEqual([]);
    const bad = await call("list_orders", { cursor: "not-a-cursor" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("without a cursor");
  });
});

describe("get_sales_summary", () => {
  it("gives the year's totals and a row per month", async () => {
    const { structuredContent } = await call("get_sales_summary", { group_by: "month" });
    expect(structuredContent.totals).toEqual({ orders: 245, revenue: 5427.15, average_order_value: 22.15 });
    expect(structuredContent.rows).toHaveLength(12);
  });

  it("groups by product and by customer", async () => {
    const byProduct = await call("get_sales_summary", { group_by: "product", limit: 3 });
    expect(byProduct.structuredContent.rows).toHaveLength(3);
    expect(byProduct.structuredContent.rows[0]).toHaveProperty("product");
    const byCustomer = await call("get_sales_summary", { group_by: "customer" });
    expect(byCustomer.structuredContent.rows[0]).toHaveProperty("customer");
  });
});

describe("create_order", () => {
  it("saves the order and its lines together, at today's list price", async () => {
    const { structuredContent, isError } = await call("create_order", {
      customer: "Al-Noor Traders",
      order_date: "2026-12-09",
      items: [
        { product: "A5 Notebook", quantity: 2 },
        { product: "stapler", quantity: 1 },
      ],
    });
    expect(isError).toBeFalsy();
    const order = structuredContent.order;
    expect(order.order_ref).toBe("SO-0246");
    expect(order.items.find((i: any) => i.product === "A5 Notebook").unit_price).toBe(3.85);
    const lines = await sqlAs<{ n: number }>(
      "app",
      `SELECT count(*)::int AS n FROM order_items i JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
       WHERE o.org_id = $1 AND o.order_ref = 'SO-0246'`,
      [seeded.orgId],
      seeded.orgId,
    );
    expect(lines[0].n).toBe(2);
  });

  it("saves nothing when one product is unknown (the transaction rolls back)", async () => {
    const before = await call("get_sales_summary", { group_by: "month" });
    const reply = await call("create_order", {
      customer: "Al-Noor Traders",
      items: [
        { product: "A5 Notebook", quantity: 1 },
        { product: "Flying Carpet", quantity: 1 },
      ],
    });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain('No product called "Flying Carpet"');
    expect(reply.content[0].text).toContain("No order was created");
    const after = await call("get_sales_summary", { group_by: "month" });
    expect(after.structuredContent.totals.orders).toBe(before.structuredContent.totals.orders);
  });

  it("rejects bad input before touching the database", async () => {
    const zero = await callToolAs(seeded.token, "create_order", { customer: "Al-Noor Traders", items: [{ product: "Stapler", quantity: 0 }] });
    expect(zero.isError).toBe(true);
    const twice = await callToolAs(seeded.token, "create_order", {
      customer: "Al-Noor Traders",
      items: [
        { product: "Stapler", quantity: 1 },
        { product: "stapler", quantity: 2 },
      ],
    });
    expect(twice.isError).toBe(true);
  });
});
