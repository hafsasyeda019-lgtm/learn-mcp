// Purchase orders and their Workflow (an extra), end to end.
//
// Real runs of the PurchaseOrderWorkflow in the local Workers runtime, driven
// through /mcp, against the Neon main branch. The test controls each run with
// the plugin's Workflow introspector (introspectWorkflow): it makes a wait
// time out, or makes a step fail once on purpose.
//   - a small order approves itself, is placed, and its delivery adds stock;
//   - a large order waits for a manager: approve, or reject;
//   - no decision in 7 days: expired;
//   - authority at run time: the approver is demoted, or the person who made
//     the order is removed, between the decision and the step that acts on it;
//   - a late delivery adds reminders to the order's history, never twice;
//   - a cancelled order stops its run.
// The company is Al-Noor's sample stockroom: approval limit PKR 50,000.
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { APPROVER_NOT_MANAGER, EXPIRED, MAX_REMINDERS, STARTER_REMOVED } from "../src/po-workflow";
import { addMember, authDb, callToolAs, connectUser, seedCompany, sqlAs, type Connected } from "./helpers";

let manager: Connected;
let staff: Connected;

const emailOf = async (userId: string) =>
  (await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string }>())!.email;

async function memberOfCompany(role: "admin" | "member", name: string): Promise<Connected> {
  const u = await connectUser({ name });
  await addMember(manager.orgId, u.userId, role);
  return connectUser({ existingEmail: await emailOf(u.userId), companyName: "PO Manager's company" });
}

const stockOf = async (sku: string): Promise<number> =>
  (await sqlAs<{ n: number }>("owner", `SELECT s.on_hand AS n FROM stock_on_hand s JOIN products p USING (org_id, product_id) WHERE p.org_id = $1 AND p.sku = $2`, [manager.orgId, sku]))[0].n;

const poOf = async (c: Connected, ref: string) => (await callToolAs(c.token, "get_purchase_order", { po_ref: ref })).structuredContent;

// SMALL: 10 x 650 = 6,500 (under the limit). LARGE: 100 x 1,150 = 115,000.
const SMALL = { supplier: "Paper House", items: [{ sku: "ENV-DL", quantity: 10 }] };
const LARGE = { supplier: "Paper House", items: [{ sku: "A4-500", quantity: 100 }], note: "For the new term" };

// Creates an order through the tool; returns its reference and its run.
async function create(c: Connected, wf: Awaited<ReturnType<typeof introspectWorkflow>>, order: Record<string, unknown>) {
  const reply = await callToolAs(c.token, "create_purchase_order", order);
  expect(reply.isError, reply.content?.[0]?.text).toBeFalsy();
  const [instance] = await wf.get();
  return { ref: reply.structuredContent.po.po_ref as string, reply, instance };
}

beforeAll(async () => {
  manager = await connectUser({ name: "PO Manager" });
  await seedCompany(manager.orgId, "a");
  staff = await memberOfCompany("member", "PO Clerk");
});

describe("a small order", () => {
  it("approves itself, is placed with the supplier, and its delivery adds the stock", async () => {
    await using wf = await introspectWorkflow(env.PURCHASE_ORDERS);
    const { ref, reply, instance } = await create(staff, wf, SMALL);
    expect(reply.structuredContent).toMatchObject({ can_approve: false });
    await instance.waitForStepResult({ name: "mark-sent" });

    const card = await poOf(staff, ref);
    expect(card.po).toMatchObject({ status: "sent", total: null, late: false }); // staff see no prices
    expect((await poOf(manager, ref)).po.total).toBe(6500);
    expect(card.po.approved_by).toMatch(/automatic/i);
    expect(card.po.expected_by).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(card.can_receive).toBe(true);
    expect(card.po.history.map((h: any) => h.event)).toEqual(["created", "auto_approved", "sent"]);

    const before = await stockOf("ENV-DL");
    const received = await callToolAs(staff.token, "confirm_delivery", { po_ref: ref });
    expect(received.isError).toBeFalsy();
    expect(await stockOf("ENV-DL")).toBe(before + 10);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ outcome: "received" });

    // A second confirmation adds nothing.
    const again = await callToolAs(staff.token, "confirm_delivery", { po_ref: ref });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain("already received");
    expect(await stockOf("ENV-DL")).toBe(before + 10);
  });

  it("a seeded order with no run can still be received (the delivery event is best effort)", async () => {
    const before = await stockOf("A5-NB");
    const received = await callToolAs(staff.token, "confirm_delivery", { po_ref: "PO-2" });
    expect(received.isError).toBeFalsy();
    expect(await stockOf("A5-NB")).toBe(before + 200);
  });
});

describe("a large order waits for a manager", () => {
  it("staff can't approve it; a manager approves and it is placed", async () => {
    await using wf = await introspectWorkflow(env.PURCHASE_ORDERS);
    const { ref, instance } = await create(staff, wf, LARGE);
    await instance.waitForStepResult({ name: "check-order" });
    expect((await poOf(manager, ref)).can_approve).toBe(true);
    expect((await poOf(staff, ref)).can_approve).toBe(false);

    const denied = await callToolAs(staff.token, "approve_purchase_order", { po_ref: ref, decision: "approve" });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain("403");

    const approved = await callToolAs(manager.token, "approve_purchase_order", { po_ref: ref, decision: "approve" });
    expect(approved.isError).toBeFalsy();
    await instance.waitForStepResult({ name: "mark-sent" });
    const po = (await poOf(manager, ref)).po;
    expect(po).toMatchObject({ status: "sent", approved_by: "you" });
    expect(po.history.map((h: any) => h.event)).toEqual(["created", "approved", "sent"]);
    // Done with this one: cancel it, which also stops its run.
    expect((await callToolAs(manager.token, "cancel_purchase_order", { po_ref: ref, reason: "test over" })).isError).toBeFalsy();
  });

  it("a manager rejects it, with a reason", async () => {
    await using wf = await introspectWorkflow(env.PURCHASE_ORDERS);
    const { ref, instance } = await create(staff, wf, LARGE);
    await instance.waitForStepResult({ name: "check-order" });
    await callToolAs(manager.token, "approve_purchase_order", { po_ref: ref, decision: "reject", reason: "Too many reams" });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ outcome: "rejected" });
    const po = (await poOf(staff, ref)).po;
    expect(po.status).toBe("rejected");
    expect(po.end_reason).toContain("Too many reams");
  });

  it("no decision within 7 days: the order expires", async () => {
    await using wf = await introspectWorkflow(env.PURCHASE_ORDERS);
    await wf.modifyAll(async (m) => {
      await m.forceEventTimeout({ name: "wait-for-approval" });
    });
    const { ref, instance } = await create(staff, wf, LARGE);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ outcome: "cancelled", reason: EXPIRED });
    expect((await poOf(staff, ref)).po).toMatchObject({ status: "cancelled", end_reason: EXPIRED });
  });
});

describe("an order with no run (loaded by the seed script)", () => {
  it("staff are refused; a manager's approval is recorded at once and the order is placed", async () => {
    expect((await callToolAs(staff.token, "approve_purchase_order", { po_ref: "PO-3", decision: "approve" })).content[0].text).toContain("403");
    const reply = await callToolAs(manager.token, "approve_purchase_order", { po_ref: "PO-3", decision: "approve" });
    expect(reply.isError).toBeFalsy();
    expect(reply.structuredContent.state).toBe("decided");
    const po = (await poOf(manager, "PO-3")).po;
    expect(po).toMatchObject({ status: "sent", approved_by: "you" });
    expect(po.expected_by).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("authority at run time", () => {
  it("a manager approves, is demoted before the run acts on it, and the order is refused", async () => {
    const approver = await memberOfCompany("admin", "Soon Demoted");
    await using wf = await introspectWorkflow(env.PURCHASE_ORDERS);
    await wf.modifyAll(async (m) => {
      // The first try of "after-approval" fails, so the real one runs 5
      // seconds later (the retry delay): time for the demotion to land.
      await m.mockStepError({ name: "after-approval" }, new Error("Neon asleep"), 1);
    });
    const { ref, instance } = await create(staff, wf, LARGE);
    await instance.waitForStepResult({ name: "check-order" });

    const approved = await callToolAs(approver.token, "approve_purchase_order", { po_ref: ref, decision: "approve" });
    expect(approved.isError).toBeFalsy(); // they WERE a manager when they approved
    await authDb().prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`).bind(manager.orgId, approver.userId).run();

    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ outcome: "rejected", reason: APPROVER_NOT_MANAGER });
    const po = (await poOf(manager, ref)).po;
    expect(po.status).toBe("rejected");
    expect(po.history.map((h: any) => h.event)).toContain("refused");
  });

  it("the person who made the order is removed before it is approved: it is cancelled, not placed", async () => {
    const leaver = await memberOfCompany("member", "Leaving Clerk");
    await using wf = await introspectWorkflow(env.PURCHASE_ORDERS);
    const { ref, instance } = await create(leaver, wf, LARGE);
    await instance.waitForStepResult({ name: "check-order" });
    expect((await callToolAs(manager.token, "remove_member", { email: await emailOf(leaver.userId) })).isError).toBeFalsy();

    await callToolAs(manager.token, "approve_purchase_order", { po_ref: ref, decision: "approve" });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ outcome: "cancelled", reason: STARTER_REMOVED });
    expect((await poOf(manager, ref)).po.status).toBe("cancelled");
  });
});

describe("late deliveries", () => {
  it("each missed round adds one reminder to the history, then the order stays open as late", async () => {
    await using wf = await introspectWorkflow(env.PURCHASE_ORDERS);
    await wf.modifyAll(async (m) => {
      for (let round = 1; round <= MAX_REMINDERS; round++) await m.forceEventTimeout({ name: `wait-for-delivery-${round}` });
    });
    const { ref, instance } = await create(staff, wf, SMALL);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ outcome: "overdue" });
    const po = (await poOf(staff, ref)).po;
    expect(po.status).toBe("sent");
    expect(po.history.filter((h: any) => h.event === "reminder")).toHaveLength(MAX_REMINDERS);
    // It can still be received afterwards.
    expect((await callToolAs(staff.token, "confirm_delivery", { po_ref: ref })).isError).toBeFalsy();
  });
});

describe("cancelling", () => {
  it("only a manager can cancel, after confirming; the run stops and stock is untouched", async () => {
    await using wf = await introspectWorkflow(env.PURCHASE_ORDERS);
    const { ref, instance } = await create(staff, wf, SMALL);
    await instance.waitForStepResult({ name: "mark-sent" });
    const before = await stockOf("ENV-DL");

    const denied = await callToolAs(staff.token, "cancel_purchase_order", { po_ref: ref, reason: "No longer needed" });
    expect(denied.content[0].text).toContain("403");

    const cancelled = await callToolAs(manager.token, "cancel_purchase_order", { po_ref: ref, reason: "No longer needed" });
    expect(cancelled.isError).toBeFalsy();
    await instance.waitForStatus("terminated");
    expect((await poOf(staff, ref)).po).toMatchObject({ status: "cancelled" });
    expect(await stockOf("ENV-DL")).toBe(before);

    const late = await callToolAs(staff.token, "confirm_delivery", { po_ref: ref });
    expect(late.isError).toBe(true);
  });

  it("a received order can't be cancelled", async () => {
    const reply = await callToolAs(manager.token, "cancel_purchase_order", { po_ref: "PO-1", reason: "oops" });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("already received");
  });
});

describe("order input", () => {
  it("refuses a product listed twice, an unknown supplier and too many lines, and creates nothing", async () => {
    const count = async () => (await sqlAs<{ n: number }>("owner", `SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1`, [manager.orgId]))[0].n;
    const before = await count();
    const twice = await callToolAs(staff.token, "create_purchase_order", { supplier: "Paper House", items: [{ sku: "ENV-DL", quantity: 1 }, { sku: "env-dl", quantity: 2 }] });
    expect(twice.content[0].text).toContain("each product once");
    const unknown = await callToolAs(staff.token, "create_purchase_order", { supplier: "Nobody Ltd", items: [{ sku: "ENV-DL", quantity: 1 }] });
    expect(unknown.content[0].text).toContain("No supplier");
    const many = await callToolAs(staff.token, "create_purchase_order", { supplier: "Paper House", items: Array.from({ length: 31 }, (_, i) => ({ sku: `X-${i}`, quantity: 1 })) });
    expect(many.isError).toBe(true);
    expect(await count()).toBe(before);
  });
});
