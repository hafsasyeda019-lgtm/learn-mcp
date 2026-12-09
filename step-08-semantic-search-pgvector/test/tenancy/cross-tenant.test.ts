// The cross-tenant suite (step 07). Two companies:
//   A  shared tier:     shared tables + row-level security (neondb)
//   B  enterprise tier: its own database (stockroom_enterprise)
// Every test acts as one company and tries to reach the other. Each attempt
// must FAIL. Both companies get the same demo sales (245 orders), so a leak
// would show up as extra rows or as the other company's changes.
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantKey } from "../../src/tenant";
import {
  addMember,
  authDb,
  callToolAs,
  connectUser,
  lastSawCompanyPage,
  makeEnterprise,
  mcpRequest,
  rpcAs,
  seedCompany,
  sqlAs,
  type Connected,
} from "../helpers";

let a: Connected; // admin of A (shared)
let b: Connected; // admin of B (enterprise)

const emailOf = async (userId: string) =>
  (await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string }>())!.email;

beforeAll(async () => {
  a = await connectUser({ name: "Shared A" });
  b = await connectUser({ name: "Enterprise B" });
  await makeEnterprise(b.orgId);
  await seedCompany(a.orgId);
  await seedCompany(b.orgId, true);
});

describe("each company sees only its own data, from its own database", () => {
  it("both see their own 245 orders", async () => {
    for (const who of [a, b]) {
      const { structuredContent } = await callToolAs(who.token, "get_sales_summary", { group_by: "month" });
      expect(structuredContent.totals.orders).toBe(245);
    }
  });

  it("B's rows live only in the dedicated database, A's only in the shared one", async () => {
    const count = (org: string, enterprise: boolean) =>
      sqlAs<{ n: number }>("owner", "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org], undefined, enterprise).then((r) => r[0].n);
    expect(await count(b.orgId, false)).toBe(0);
    expect(await count(b.orgId, true)).toBe(245);
    expect(await count(a.orgId, false)).toBe(245);
    expect(await count(a.orgId, true)).toBe(0);
  });

  it("list_my_companies shows the tier of the company this connection speaks for", async () => {
    const mine = await callToolAs(b.token, "list_my_companies", {});
    expect(mine.structuredContent.companies).toEqual([{ name: "Enterprise B's company", role: "admin", tier: "enterprise", current: true }]);
  });
});

describe("A tries to reach B", () => {
  it("a guessed order reference: B's new order is 'not found' for A", async () => {
    const created = await callToolAs(b.token, "create_order", { customer: "Al-Noor Traders", items: [{ product: "A5 Notebook", quantity: 1 }] });
    expect(created.isError).toBeFalsy();
    const ref = created.structuredContent.order.order_ref; // SO-0246, only B has it
    expect((await callToolAs(b.token, "get_order", { order_ref: ref })).isError).toBeFalsy();
    const guess = await callToolAs(a.token, "get_order", { order_ref: ref });
    expect(guess.isError).toBe(true);
    expect(guess.content[0].text).toContain("No order");
  });

  it("a tool argument naming B's company is ignored: A still gets only A's data", async () => {
    const reply = await callToolAs(a.token, "get_sales_summary", { group_by: "month", org_id: b.orgId, user_id: b.userId });
    // Either refused, or answered for A. Never B's figures.
    if (!reply.isError) expect(reply.structuredContent.totals.orders).toBe(245);
  });

  it("no tool accepts a company or user ID as input", async () => {
    const { result } = await rpcAs(a.token, "tools/list");
    for (const tool of result.tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      for (const p of props) expect(p, `${tool.name}.${p}`).not.toMatch(/org|company|tenant|user_?id/i);
    }
  });

  it("KV keys: A's settings change never shows up for B", async () => {
    const saved = await callToolAs(a.token, "update_company_settings", { currency: "USD", sales_threshold: 500 });
    expect(saved.structuredContent.settings.currency).toBe("USD");
    const bSettings = await callToolAs(b.token, "get_company_settings", {});
    expect(bSettings.structuredContent.settings.currency).toBe("PKR");
    // Read A's settings so they're cached, then check the cache entries are apart.
    await callToolAs(a.token, "get_company_settings", {});
    const aCached = await env.CACHE.get<any>(tenantKey(a, "settings"), "json");
    const bCached = await env.CACHE.get<any>(tenantKey(b, "settings"), "json");
    expect(aCached.currency).toBe("USD");
    expect(bCached.currency).toBe("PKR");
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
  });

  it("a query with its WHERE clause removed: row-level security still hides other companies", async () => {
    // As the connector role with company A set, exactly like the Worker.
    const [shared] = await sqlAs<{ mine: number; others: number }>(
      "app",
      "SELECT count(*) FILTER (WHERE org_id = $1)::int AS mine, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM orders",
      [a.orgId],
      a.orgId,
    );
    expect(shared).toEqual({ mine: 245, others: 0 });
    // Asking for B's rows by name gives nothing either.
    const [named] = await sqlAs<{ n: number }>("app", "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [b.orgId], a.orgId);
    expect(named.n).toBe(0);
    // Even pointed at B's dedicated database, company A sees none of B's rows.
    const [dedicated] = await sqlAs<{ n: number }>("app", "SELECT count(*)::int AS n FROM orders", [], a.orgId, true);
    expect(dedicated.n).toBe(0);
    // And with no company set at all, nothing (fails closed).
    const [none] = await sqlAs<{ n: number }>("app", "SELECT count(*)::int AS n FROM company_settings", []);
    expect(none.n).toBe(0);
  });

  it("switching to a company A doesn't belong to is refused", async () => {
    const res = await a.browser.fetch("/api/auth/organization/set-active", { organizationId: b.orgId });
    expect(res.ok).toBe(false);
  });

  it("an admin of A can't remove a member of B", async () => {
    const reply = await callToolAs(a.token, "remove_member", { email: await emailOf(b.userId) });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("Nobody with the email");
  });
});

describe("one user in two companies picks each in turn", () => {
  it("each connection speaks for the company chosen, on that company's database", async () => {
    const c = await connectUser({ name: "Two Hats" });
    await addMember(b.orgId, c.userId, "member");
    const email = await emailOf(c.userId);

    const asB = await connectUser({ existingEmail: email, companyName: "Enterprise B's company" });
    expect(lastSawCompanyPage).toBe(true);
    expect(asB.orgId).toBe(b.orgId);
    // Exactly what B's own admin sees (245 demo orders plus any B created above).
    const bOwn = await callToolAs(b.token, "get_sales_summary", { group_by: "month" });
    expect((await callToolAs(asB.token, "get_sales_summary", { group_by: "month" })).structuredContent.totals).toEqual(bOwn.structuredContent.totals);

    const asOwn = await connectUser({ existingEmail: email, companyName: "Two Hats's company" });
    expect(asOwn.orgId).toBe(c.orgId);
    const own = await callToolAs(asOwn.token, "get_sales_summary", { group_by: "month" });
    expect(own.structuredContent.rows).toEqual([]); // nothing seeded: none of B's orders
  });
});

describe("access after removal or demotion", () => {
  it("a removed member is refused on their very next call", async () => {
    const d = await connectUser({ name: "Leaver" });
    await addMember(a.orgId, d.userId, "member");
    const dInA = await connectUser({ existingEmail: await emailOf(d.userId), companyName: "Shared A's company" });
    expect((await callToolAs(dInA.token, "list_orders", { limit: 1 })).isError).toBeFalsy();

    const removed = await callToolAs(a.token, "remove_member", { email: await emailOf(d.userId) });
    expect(removed.isError).toBeFalsy();

    const after = await exports.default.fetch(mcpRequest(dInA.token, "tools/call", { name: "list_orders", arguments: {} }, "list_orders"));
    expect(after.status).toBe(403);
  });

  it("a demoted admin loses admin tools on the next call, and members are refused them", async () => {
    const e = await connectUser({ name: "Demoted" });
    await addMember(a.orgId, e.userId, "admin");
    const eInA = await connectUser({ existingEmail: await emailOf(e.userId), companyName: "Shared A's company" });
    expect((await callToolAs(eInA.token, "update_company_settings", { fiscal_year_start: 1 })).isError).toBeFalsy();

    await authDb().prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`).bind(a.orgId, e.userId).run();
    for (const [tool, args] of [
      ["update_company_settings", { fiscal_year_start: 2 }],
      ["invite_member", { email: "someone@example.com" }],
      ["remove_member", { email: "someone@example.com" }],
      ["list_company_members", {}],
    ] as const) {
      const reply = await callToolAs(eInA.token, tool, args);
      expect(reply.isError, tool).toBe(true);
      expect(reply.content[0].text, tool).toContain("403");
    }
  });

  it("the last admin can't be removed, and an admin can't remove themself", async () => {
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

    // Someone else can't use the link.
    expect((await stranger.browser.fetch("/api/auth/organization/accept-invitation", { invitationId })).status).toBe(403);
    // The right person, but the email isn't verified yet (the server sends no email).
    expect((await invitee.browser.fetch("/api/auth/organization/accept-invitation", { invitationId })).status).toBe(403);
    // Once verified, they can join.
    await authDb().prepare(`UPDATE "user" SET emailVerified = 1 WHERE id = ?`).bind(invitee.userId).run();
    const ok = await invitee.browser.fetch("/api/auth/organization/accept-invitation", { invitationId });
    expect(ok.status).toBe(200);
    const member = await authDb().prepare(`SELECT role FROM member WHERE organizationId = ? AND userId = ?`).bind(a.orgId, invitee.userId).first();
    expect(member).toEqual({ role: "member" });
  });
});
