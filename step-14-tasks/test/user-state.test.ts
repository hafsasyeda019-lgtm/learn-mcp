// Step 11: the UserState Durable Object, and the draft-order tools that use it.
//
// Three kinds of test:
// 1. The object on its own (no Neon): naming, isolation between users and
//    companies, the exact rate limit under truly simultaneous calls, and the
//    24-hour clean-up alarm.
// 2. The draft tools end to end through /mcp, against the step-14-dev branch:
//    build a draft over several calls, place it, and retry safely.
// 3. The rate limit as the model sees it: the 21st write in a minute is
//    refused with an error that says when to try again.
//
// Every test uses its own user or object name, so no test can use up another
// test's rate limit or see its draft (practice question 10).
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_TTL_MS, userStateFor, WRITE_LIMIT, WRITE_WINDOW_MS, type Draft, type UserState } from "../src/user-state";
import { callToolAs, connectUser, seedCompany, sqlAs, type Connected } from "./helpers";

// A made-up user in a made-up company, for tests that call the object directly.
const someone = (userId = "u1") => ({ orgId: `org-${crypto.randomUUID()}`, userId });

describe("UserState naming", () => {
  it("names the object from the company AND the user", () => {
    expect(tenantObjectName({ orgId: "org-a", userId: "u1" })).toBe("org:org-a:user:u1");
  });

  it("gives the same user ID in two companies two different objects", async () => {
    const inA = someone("same-user");
    const inB = someone("same-user");
    const idA = env.USER_STATE.idFromName(tenantObjectName(inA));
    const idB = env.USER_STATE.idFromName(tenantObjectName(inB));
    expect(idA.equals(idB)).toBe(false);

    // And the drafts really are apart: a draft in company A is not in B.
    await userStateFor(env, inA).addToDraft({ customer: "Al-Noor Traders", items: [{ product: "A5 Notebook", quantity: 2 }] });
    expect(await userStateFor(env, inA).getDraft()).not.toBeNull();
    expect(await userStateFor(env, inB).getDraft()).toBeNull();
  });

  it("finds the same object again from the same verified IDs", async () => {
    const user = someone();
    await userStateFor(env, user).addToDraft({ items: [{ product: "Stapler", quantity: 1 }] });
    // A new stub, as another copy of the Worker would make, reaches the same draft.
    const again = await userStateFor(env, { ...user }).getDraft();
    expect(again?.items).toEqual([{ product: "Stapler", quantity: 1 }]);
  });

  it("refuses an ID that could fake another name", () => {
    expect(() => tenantObjectName({ orgId: "org-a:user:victim", userId: "u1" })).toThrow();
    expect(() => tenantObjectName({ orgId: "org-a", userId: "u1:x" })).toThrow();
  });
});

describe("UserState rate limit", () => {
  it("lets exactly 20 of 25 truly simultaneous writes through", async () => {
    const stub = userStateFor(env, someone());
    const results = await Promise.all(Array.from({ length: 25 }, () => stub.checkWriteLimit()));
    const allowed = results.filter((r) => r.ok);
    const refused = results.filter((r) => !r.ok);
    expect(allowed).toHaveLength(WRITE_LIMIT);
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      if (r.ok) continue;
      expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it("allows writes again once the minute has passed", async () => {
    const stub = userStateFor(env, someone());
    const start = Date.now();
    for (let i = 0; i < WRITE_LIMIT; i++) expect((await stub.checkWriteLimit(start)).ok).toBe(true);
    expect(await stub.checkWriteLimit(start + 1_000)).toEqual({ ok: false, retryAfterSeconds: 59 });
    expect((await stub.checkWriteLimit(start + WRITE_WINDOW_MS + 1)).ok).toBe(true);
  });

  it("keeps each user's count apart", async () => {
    const busy = userStateFor(env, someone());
    await Promise.all(Array.from({ length: WRITE_LIMIT }, () => busy.checkWriteLimit()));
    expect((await busy.checkWriteLimit()).ok).toBe(false);
    expect((await userStateFor(env, someone()).checkWriteLimit()).ok).toBe(true);
  });
});

describe("UserState clean-up alarm", () => {
  it("clears a draft left untouched for 24 hours", async () => {
    const stub = userStateFor(env, someone());
    await stub.addToDraft({ items: [{ product: "Stapler", quantity: 1 }] });
    // Pretend the last change was 25 hours ago.
    await runInDurableObject(stub, async (_instance: UserState, state) => {
      const draft = (await state.storage.get<Draft>("draft"))!;
      await state.storage.put("draft", { ...draft, updated_at: new Date(Date.now() - DRAFT_TTL_MS - 3_600_000).toISOString() });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
  });

  it("keeps a draft that changed since the alarm was set, and sets a new alarm", async () => {
    const stub = userStateFor(env, someone());
    await stub.addToDraft({ items: [{ product: "Stapler", quantity: 1 }] });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).not.toBeNull();
    const next = await runInDurableObject(stub, (_instance: UserState, state) => state.storage.getAlarm());
    expect(next).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);
  });

  it("removes the alarm when the draft is cleared", async () => {
    const stub = userStateFor(env, someone());
    await stub.addToDraft({ items: [{ product: "Stapler", quantity: 1 }] });
    expect(await stub.clearDraft()).toBe(true);
    expect(await runInDurableObject(stub, (_instance: UserState, state) => state.storage.getAlarm())).toBeNull();
  });
});

describe("draft order tools", () => {
  let rep: Connected;
  const call = (name: string, args: Record<string, unknown> = {}) => callToolAs(rep.token, name, args);

  beforeAll(async () => {
    rep = await connectUser({ name: "Draft Rep" });
    await seedCompany(rep.orgId);
  });

  it("builds an order over several calls, places it, then clears the draft", async () => {
    expect((await call("view_draft")).structuredContent.draft).toBeNull();

    await call("add_to_draft", { customer: "Al-Noor Traders", items: [{ product: "A5 Notebook", quantity: 2 }] });
    await call("add_to_draft", { items: [{ product: "a5 notebook", quantity: 3 }, { product: "Stapler", quantity: 1 }] });
    const { structuredContent } = await call("view_draft");
    expect(structuredContent.draft.customer).toBe("Al-Noor Traders");
    expect(structuredContent.draft.items).toEqual([
      { product: "A5 Notebook", quantity: 5 },
      { product: "Stapler", quantity: 1 },
    ]);

    const placed = await call("submit_draft", { order_date: "2026-12-10" });
    expect(placed.isError).toBeFalsy();
    expect(placed.structuredContent.already_placed).toBe(false);
    expect(placed.structuredContent.order.order_ref).toMatch(/^SO-\d{4}$/);
    expect(placed.structuredContent.order.items).toHaveLength(2);
    expect((await call("view_draft")).structuredContent.draft).toBeNull();

    // The order is in Neon, with the draft's id.
    const rows = await sqlAs<{ draft_id: string }>(
      "owner",
      "SELECT draft_id FROM orders WHERE org_id = $1 AND order_ref = $2",
      [rep.orgId, placed.structuredContent.order.order_ref],
    );
    expect(rows[0].draft_id).toBe(structuredContent.draft.draft_id);
  });

  it("never places the same draft twice, even if clearing it failed", async () => {
    await call("add_to_draft", { customer: "Al-Noor Traders", items: [{ product: "Stapler", quantity: 1 }] });
    const draft = (await call("view_draft")).structuredContent.draft as Draft;
    const first = await call("submit_draft", {});
    expect(first.structuredContent.already_placed).toBe(false);

    // Simulate "the order was saved, but the connection dropped before the
    // draft was cleared": put the same draft back, then retry.
    await runInDurableObject(userStateFor(env, rep), (_instance: UserState, state) => state.storage.put("draft", draft));
    const retry = await call("submit_draft", {});
    expect(retry.isError).toBeFalsy();
    expect(retry.structuredContent.already_placed).toBe(true);
    expect(retry.structuredContent.order.order_ref).toBe(first.structuredContent.order.order_ref);
    expect(retry.content[0].text).toContain("already placed");

    const rows = await sqlAs("owner", "SELECT 1 FROM orders WHERE org_id = $1 AND draft_id = $2", [rep.orgId, draft.draft_id]);
    expect(rows).toHaveLength(1);
    expect((await call("view_draft")).structuredContent.draft).toBeNull();
  });

  it("keeps the draft when the order can't be placed, and says how to fix it", async () => {
    await call("add_to_draft", { customer: "Al-Noor Traders", items: [{ product: "Flying Carpet", quantity: 1 }] });
    const result = await call("submit_draft", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Flying Carpet");
    expect(result.content[0].text).toContain("draft was kept");
    expect((await call("view_draft")).structuredContent.draft).not.toBeNull();
    expect((await call("clear_draft")).structuredContent.cleared).toBe(true);
  });

  it("asks for a customer before placing a draft without one", async () => {
    await call("add_to_draft", { items: [{ product: "Stapler", quantity: 1 }] });
    const result = await call("submit_draft", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("no customer");
    await call("clear_draft");
  });

  it("shows one user's draft to nobody else", async () => {
    const other = await connectUser({ name: "Other Rep" });
    await call("add_to_draft", { customer: "Al-Noor Traders", items: [{ product: "Stapler", quantity: 1 }] });
    expect((await callToolAs(other.token, "view_draft", {})).structuredContent.draft).toBeNull();
    await call("clear_draft");
  });
});

describe("rate limit through the tools", () => {
  it("refuses the 21st write in a minute with a clear, recoverable error", async () => {
    const user = await connectUser({ name: "Busy Rep" });
    for (let i = 0; i < WRITE_LIMIT; i++) {
      const ok = await callToolAs(user.token, "add_to_draft", { items: [{ product: "Stapler", quantity: 1 }] });
      expect(ok.isError, `call ${i + 1}`).toBeFalsy();
    }
    const refused = await callToolAs(user.token, "add_to_draft", { items: [{ product: "Stapler", quantity: 1 }] });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/at most 20 changes per minute, and nothing was changed\. Wait \d+ seconds/);

    // Nothing was changed: still 20 staplers. Reads are never limited.
    const view = await callToolAs(user.token, "view_draft", {});
    expect(view.structuredContent.draft.items).toEqual([{ product: "Stapler", quantity: 20 }]);

    // Every write tool checks the same limit, e.g. create_order.
    const order = await callToolAs(user.token, "create_order", { customer: "x", items: [{ product: "Stapler", quantity: 1 }] });
    expect(order.content[0].text).toContain("Rate limit reached");
  });
});
