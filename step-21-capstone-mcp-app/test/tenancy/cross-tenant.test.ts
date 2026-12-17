// The cross-tenant suite. Two companies on the shared tables:
//   A  Al-Noor Distributors' sample stockroom (8 products, 3 suppliers)
//   B  Bright Books' sample stockroom (6 products, 2 suppliers)
// Both have purchase orders PO-1 to PO-3, so a guessed reference always
// names a real order of the OTHER company. Every test acts as one company and
// tries to reach the other; each attempt must FAIL. A leak would show up as
// extra rows, the other company's SKUs, or the other company's changes.
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantKey } from "../../src/tenant";
import { addMember, authDb, BUSINESS_TABLES, callToolAs, connectUser, lastSawCompanyPage, mcpRequest, rpcAs, seedCompany, sqlAs, type Connected } from "../helpers";

let a: Connected; // manager of A
let b: Connected; // manager of B

const emailOf = async (userId: string) =>
  (await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string }>())!.email;
const skusOf = async (c: Connected) =>
  ((await callToolAs(c.token, "list_products", { limit: 50 })).structuredContent.products as { sku: string }[]).map((p) => p.sku).sort();
const onHand = async (orgId: string, sku: string) =>
  (await sqlAs<{ n: number }>("owner", `SELECT on_hand::int AS n FROM stock_on_hand s JOIN products p USING (org_id, product_id) WHERE p.org_id = $1 AND p.sku = $2`, [orgId, sku]))[0]?.n;

beforeAll(async () => {
  a = await connectUser({ name: "Shared A" });
  b = await connectUser({ name: "Shared B" });
  await seedCompany(a.orgId, "a");
  await seedCompany(b.orgId, "b");
});

describe("each company sees only its own data", () => {
  it("products, suppliers and orders are each company's own", async () => {
    expect(await skusOf(a)).toHaveLength(8);
    expect(await skusOf(b)).toHaveLength(6);
    expect((await skusOf(a)).some((s) => s.startsWith("BK-"))).toBe(false);
    expect((await skusOf(b)).some((s) => s === "A4-500")).toBe(false);
    const aSuppliers = (await callToolAs(a.token, "list_suppliers", {})).structuredContent.suppliers.map((s: any) => s.name);
    expect(aSuppliers).not.toContain("Readings Wholesale");
    const aOrders = (await callToolAs(a.token, "list_purchase_orders", { status: "all" })).structuredContent.orders;
    expect(aOrders.map((o: any) => o.supplier)).not.toContain("Sang-e-Meel Distributors");
  });

  it("the dashboard counts only the caller's company", async () => {
    const dash = (await callToolAs(b.token, "show_inventory_dashboard", {})).structuredContent;
    expect(dash.kpis.products).toBe(6);
    expect(dash.value_by_supplier.map((s: any) => s.supplier).sort()).toEqual(["Readings Wholesale", "Sang-e-Meel Distributors"]);
  });
});

describe("A tries to reach B", () => {
  it("a guessed order reference gives A its OWN PO-1, never B's", async () => {
    const mine = (await callToolAs(a.token, "get_purchase_order", { po_ref: "PO-1" })).structuredContent.po;
    expect(mine.supplier).toBe("Paper House");
    const theirs = (await callToolAs(b.token, "get_purchase_order", { po_ref: "PO-1" })).structuredContent.po;
    expect(theirs.supplier).toBe("Sang-e-Meel Distributors");
  });

  it("an order number only B has is 'not found' for A", async () => {
    const created = await callToolAs(b.token, "create_purchase_order", { supplier: "Readings Wholesale", items: [{ sku: "BK-ATLAS", quantity: 5 }] });
    expect(created.isError).toBeFalsy();
    const ref = created.structuredContent.po.po_ref; // PO-4, only B has it
    for (const [tool, args] of [
      ["get_purchase_order", { po_ref: ref }],
      ["confirm_delivery", { po_ref: ref }],
      ["approve_purchase_order", { po_ref: ref, decision: "approve" }],
      ["cancel_purchase_order", { po_ref: ref, reason: "guess" }],
    ] as const) {
      const guess = await callToolAs(a.token, tool, args);
      expect(guess.isError, tool).toBe(true);
      expect(guess.content[0].text, tool).toContain("No purchase order");
    }
  });

  it("B's SKUs can't be moved, ordered or changed by A", async () => {
    const before = await onHand(b.orgId, "BK-MATH-05");
    const moved = await callToolAs(a.token, "record_stock_movement", { sku: "BK-MATH-05", kind: "issued", quantity: 1 });
    expect(moved.isError).toBe(true);
    expect(moved.content[0].text).toContain("No product");
    const ordered = await callToolAs(a.token, "create_purchase_order", { supplier: "Paper House", items: [{ sku: "BK-MATH-05", quantity: 1 }] });
    expect(ordered.isError).toBe(true);
    const updated = await callToolAs(a.token, "update_product", { sku: "BK-MATH-05", unit_cost: 1 });
    expect(updated.isError).toBe(true);
    expect(await onHand(b.orgId, "BK-MATH-05")).toBe(before);
  });

  it("B's supplier name means nothing to A", async () => {
    const reply = await callToolAs(a.token, "create_purchase_order", { supplier: "Readings Wholesale", items: [{ sku: "A4-500", quantity: 1 }] });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("No supplier");
  });

  it("a tool argument naming B's company is ignored: A still gets only A's data", async () => {
    const reply = await callToolAs(a.token, "list_products", { org_id: b.orgId, user_id: b.userId });
    // Either refused, or answered for A. Never B's products.
    if (!reply.isError) expect(reply.structuredContent.products.some((p: any) => p.sku.startsWith("BK-"))).toBe(false);
  });

  it("no tool accepts a company or user ID as input", async () => {
    const { result } = await rpcAs(a.token, "tools/list");
    for (const tool of result.tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      for (const p of props) expect(p, `${tool.name}.${p}`).not.toMatch(/org|company|tenant|user_?id/i);
    }
  });

  it("KV keys: A's settings change never shows up for B", async () => {
    const saved = await callToolAs(a.token, "update_company_settings", { currency: "USD", po_approval_limit: 500 });
    expect(saved.structuredContent.settings.currency).toBe("USD");
    const bSettings = await callToolAs(b.token, "get_company_settings", {});
    expect(bSettings.structuredContent.settings).toEqual({ currency: "PKR", po_approval_limit: 25000 });
    await callToolAs(a.token, "get_company_settings", {});
    const aCached = await env.CACHE.get<any>(tenantKey(a, "settings"), "json");
    const bCached = await env.CACHE.get<any>(tenantKey(b, "settings"), "json");
    expect(aCached.currency).toBe("USD");
    expect(bCached.currency).toBe("PKR");
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
  });

  it.each(BUSINESS_TABLES)("%s: a query with its WHERE clause removed still sees only A's rows", async (table) => {
    // As the connector role with company A set, exactly like the Worker.
    const [r] = await sqlAs<{ others: number }>("app", `SELECT count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`, [a.orgId], a.orgId);
    expect(r.others).toBe(0);
    // With no company set at all: nothing (fails closed).
    const [none] = await sqlAs<{ n: number }>("app", `SELECT count(*)::int AS n FROM ${table}`);
    expect(none.n).toBe(0);
  });

  it("the stock view obeys the same policies (security_invoker)", async () => {
    const [r] = await sqlAs<{ others: number }>("app", `SELECT count(*) FILTER (WHERE org_id <> $1)::int AS others FROM stock_on_hand`, [a.orgId], a.orgId);
    expect(r.others).toBe(0);
  });

  it("A can't write a row for B, even naming B's org_id directly", async () => {
    await expect(
      sqlAs("app", `INSERT INTO suppliers (org_id, name, lead_time_days) VALUES ($1, 'Sneaky', 1)`, [b.orgId], a.orgId),
    ).rejects.toThrow(/row-level security/);
  });

  it("switching to a company A doesn't belong to is refused", async () => {
    const res = await a.browser.fetch("/api/auth/organization/set-active", { organizationId: b.orgId });
    expect(res.ok).toBe(false);
  });

  it("a manager of A can't remove a member of B", async () => {
    const reply = await callToolAs(a.token, "remove_member", { email: await emailOf(b.userId) });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("Nobody with the email");
  });
});

describe("one user in two companies picks each in turn", () => {
  it("each connection speaks for the company chosen", async () => {
    const c = await connectUser({ name: "Two Hats" });
    await addMember(b.orgId, c.userId, "member");
    const email = await emailOf(c.userId);

    const asB = await connectUser({ existingEmail: email, companyName: "Shared B's company" });
    expect(lastSawCompanyPage).toBe(true);
    expect(asB.orgId).toBe(b.orgId);
    expect(await skusOf(asB)).toEqual(await skusOf(b));

    const asOwn = await connectUser({ existingEmail: email, companyName: "Two Hats's company" });
    expect(asOwn.orgId).toBe(c.orgId);
    expect(await skusOf(asOwn)).toEqual([]); // nothing seeded: none of B's products
  });
});

describe("access after removal or demotion", () => {
  it("a removed member is refused on their very next call", async () => {
    const d = await connectUser({ name: "Leaver" });
    await addMember(a.orgId, d.userId, "member");
    const dInA = await connectUser({ existingEmail: await emailOf(d.userId), companyName: "Shared A's company" });
    expect((await callToolAs(dInA.token, "list_products", { limit: 1 })).isError).toBeFalsy();

    const removed = await callToolAs(a.token, "remove_member", { email: await emailOf(d.userId) });
    expect(removed.isError).toBeFalsy();

    const after = await exports.default.fetch(mcpRequest(dInA.token, "tools/call", { name: "list_products", arguments: {} }, "list_products"));
    expect(after.status).toBe(403);
  });

  it("a demoted manager loses manager tools on the next call", async () => {
    const e = await connectUser({ name: "Demoted" });
    await addMember(a.orgId, e.userId, "admin");
    const eInA = await connectUser({ existingEmail: await emailOf(e.userId), companyName: "Shared A's company" });
    expect((await callToolAs(eInA.token, "list_company_members", {})).isError).toBeFalsy();

    await authDb().prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`).bind(a.orgId, e.userId).run();
    for (const [tool, args] of [
      ["update_company_settings", { po_approval_limit: 2 }],
      ["invite_member", { email: "someone@example.com" }],
      ["remove_member", { email: "someone@example.com" }],
      ["list_company_members", {}],
      ["approve_purchase_order", { po_ref: "PO-3", decision: "approve" }],
      ["cancel_purchase_order", { po_ref: "PO-3", reason: "test" }],
      ["add_supplier", { name: "New Supplier" }],
      ["record_stock_movement", { sku: "A4-500", kind: "counted", quantity: 1 }],
    ] as const) {
      const reply = await callToolAs(eInA.token, tool, args);
      expect(reply.isError, tool).toBe(true);
      expect(reply.content[0].text, tool).toContain("403");
    }
  });

  it("an admin can't remove themself", async () => {
    const self = await callToolAs(b.token, "remove_member", { email: await emailOf(b.userId) });
    expect(self.isError).toBe(true);
  });
});

describe("invitations", () => {
  it("only the invited user, with a verified email, can accept", async () => {
    const invitee = await connectUser({ name: "Invitee" });
    const stranger = await connectUser({ name: "Stranger" });
    const email = await emailOf(invitee.userId);

    const invited = await callToolAs(a.token, "invite_member", { email });
    expect(invited.isError).toBeFalsy();
    const invitationId = new URL(invited.structuredContent.acceptUrl).searchParams.get("id");

    expect((await stranger.browser.fetch("/api/auth/organization/accept-invitation", { invitationId })).status).toBe(403);
    expect((await invitee.browser.fetch("/api/auth/organization/accept-invitation", { invitationId })).status).toBe(403);
    await authDb().prepare(`UPDATE "user" SET emailVerified = 1 WHERE id = ?`).bind(invitee.userId).run();
    const ok = await invitee.browser.fetch("/api/auth/organization/accept-invitation", { invitationId });
    expect(ok.status).toBe(200);
    const member = await authDb().prepare(`SELECT role FROM member WHERE organizationId = ? AND userId = ?`).bind(a.orgId, invitee.userId).first();
    expect(member).toEqual({ role: "member" });
  });
});
