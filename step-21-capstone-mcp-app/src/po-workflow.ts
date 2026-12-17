// The PurchaseOrderWorkflow (an extra, step 13): one durable run per purchase
// order, inside the same Worker that serves /mcp (cloudflare.config.ts).
//
// Why a Workflow: an order may wait DAYS for a manager, then a week or more
// for the delivery, with a reminder when it is late. One tool call can't
// wait that long, and a status column alone can't send a reminder or
// re-check the approver when the answer finally comes.
//
// The run, in one picture:
//
//   check-order ─┬─ [total at or below the company's limit] auto-approved
//                └─ wait-for-approval (up to 7 days) ─ after-approval
//   ─ mark-sent ─ wait-for-delivery-1 (3 days) ─ reminder-1 ─ ... ─ reminder-5
//
// Each step.do("name", ...) is a SAVED step: if the Worker restarts, the run
// replays and every finished step returns its saved result instead of
// running again. So step names never change between runs, every write
// happens inside a step, and every write is idempotent (each state change
// only moves the order on from the status it expects).
//
// Who does what:
//   - approve_purchase_order sends the approval EVENT to this run; the run
//     re-checks in D1 that the approver is STILL a manager before it acts
//     (authority at run time, book lesson 20.14).
//   - confirm_delivery writes the stock and the 'received' status itself, in
//     one transaction, then sends the delivery event so the run stops
//     reminding. If that event is lost, the next reminder step finds the
//     order received and ends the run anyway.
//   - cancel_purchase_order ends the order in Neon and terminates the run.
//
// Tenant isolation: the run carries the tenant envelope (company, user,
// request), set by the tool from the verified token. Every step re-checks the
// company and the starter in D1 and runs inside forTenant().
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { forTenant, type Tx } from "./db";
import { addHistory, approvePo, endPo, findPo, markSent, poRef } from "./inventory";
import { backgroundTenant, recheckEnvelope, type TenantEnvelope } from "./tenant";
import { linkToStarter, traceRefSchema } from "./telemetry";

// Steps that read or write Neon: retried 3 times (5, 10, then 20 seconds
// apart) if the database is asleep or a connection drops.
const DB_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

export const APPROVAL_EVENT = "po-approval";
export const DELIVERY_EVENT = "po-delivery";
export const APPROVAL_TIMEOUT = "7 days";
export const REMINDER_EVERY = "3 days";
export const MAX_REMINDERS = 5;
// Who may approve: a manager. Better Auth's "admin" and "owner" roles are
// managers in this product (src/tenant.ts maps them to "admin").
export const APPROVER_ROLE = "admin";

// The run's parameters, checked before they are trusted. The schema names
// orgId and userId only inside the envelope, which the TOOL fills from the
// verified token (ARCHITECTURE.md rule 6).
export const poParams = z.object({
  poId: z.uuid(),
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1), trace: traceRefSchema.optional() }),
});
export type PoParams = z.infer<typeof poParams>;

export const approvalPayload = z.object({ approverId: z.string().min(1), decision: z.enum(["approve", "reject"]), reason: z.string().max(300).optional() });
export type ApprovalPayload = z.infer<typeof approvalPayload>;

export const STARTER_REMOVED = "Cancelled: the person who made this order is no longer a member of the company.";
export const APPROVER_NOT_MANAGER = "Refused: the person who approved it is no longer a manager. Another manager can approve it again with a new order.";
export const EXPIRED = "Expired: no manager approved it within 7 days. Make a new order if it is still needed.";

export type PoOutcome = { outcome: "received" | "rejected" | "cancelled" | "overdue" | "gone"; reason?: string };

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, PoParams> {
  // Runs fn in one transaction on the company's database, after re-checking
  // in D1 who the starter is NOW. The role passed on is the starter's.
  private async withRun<T>(envelope: TenantEnvelope, fn: (tx: Tx, starterRole: string | null) => Promise<T>): Promise<T> {
    const check = await recheckEnvelope(this.env.AUTH_DB, envelope);
    if (!check.company) throw new NonRetryableError("The company no longer exists, so the order was stopped.");
    const tenant = backgroundTenant(envelope, { ...check, company: check.company }, "workflow:purchase-order");
    return forTenant(this.env, tenant, (tx) => fn(tx, check.role));
  }

  async run(event: Readonly<WorkflowEvent<PoParams>>, step: WorkflowStep): Promise<PoOutcome> {
    const parsed = poParams.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The order's parameters are not valid.");
    const { poId, envelope } = parsed.data;
    const orgId = envelope.orgId;
    linkToStarter(envelope.trace, { "stockroom.org": orgId, "stockroom.request_id": envelope.requestId, "stockroom.po": poId });
    const log = (what: string, extra: Record<string, unknown> = {}) =>
      console.log(JSON.stringify({ org: orgId, user: envelope.userId, requestId: envelope.requestId, event: `po.${what}`, poId, ...extra }));

    // 1. The order must exist in THIS company and be the starter's; the
    //    starter must still be a member. Small orders approve themselves.
    const checked = await step.do("check-order", DB_STEP, () =>
      this.withRun(envelope, async (tx, role) => {
        const po = await findPo(tx, orgId, { poId });
        if (!po || po.created_by !== envelope.userId) throw new NonRetryableError("This order was not found in the company.");
        if (po.status !== "pending_approval") return { next: "skip" as const, status: po.status };
        if (role === null) {
          await endPo(tx, orgId, poId, "cancelled", "cancelled", null, STARTER_REMOVED);
          return { next: "end" as const, reason: STARTER_REMOVED };
        }
        const [settings] = await tx.query<{ limit: number }>(`SELECT po_approval_limit::float8 AS limit FROM company_settings WHERE org_id = $1`, [orgId]);
        const limit = settings?.limit ?? 50_000;
        if (po.total <= limit) {
          await approvePo(tx, orgId, poId, "workflow", true);
          return { next: "send" as const };
        }
        return { next: "wait" as const, number: po.po_number };
      }),
    );
    if (checked.next === "end") return { outcome: "cancelled", reason: checked.reason };
    if (checked.next === "skip" && checked.status !== "approved" && checked.status !== "sent") return { outcome: "gone" };

    // 2. Over the limit: wait for a manager's decision. While it waits, the
    //    run is stored, not running, and uses no CPU.
    if (checked.next === "wait") {
      let decision: ApprovalPayload | null = null;
      try {
        const evt = await step.waitForEvent<ApprovalPayload>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
        const payload = approvalPayload.safeParse(evt.payload);
        if (!payload.success) throw new NonRetryableError("The approval event was not valid.");
        decision = payload.data;
      } catch (err) {
        if (err instanceof NonRetryableError) throw err;
        decision = null; // the wait timed out
      }
      // Authority at run time: re-check the approver NOW, not when they clicked.
      const after = await step.do("after-approval", DB_STEP, async () => {
        const approver = decision ? await recheckEnvelope(this.env.AUTH_DB, { ...envelope, userId: decision.approverId }) : null;
        return this.withRun(envelope, async (tx, starterRole) => {
          if (decision === null) {
            await endPo(tx, orgId, poId, "cancelled", "expired", null, EXPIRED);
            return { go: false as const, outcome: "cancelled" as const, reason: EXPIRED };
          }
          if (starterRole === null) {
            await endPo(tx, orgId, poId, "cancelled", "cancelled", null, STARTER_REMOVED);
            return { go: false as const, outcome: "cancelled" as const, reason: STARTER_REMOVED };
          }
          if (approver?.role !== APPROVER_ROLE) {
            await endPo(tx, orgId, poId, "rejected", "refused", decision.approverId, APPROVER_NOT_MANAGER);
            return { go: false as const, outcome: "rejected" as const, reason: APPROVER_NOT_MANAGER };
          }
          if (decision.decision === "reject") {
            const reason = `Rejected by a manager${decision.reason ? `: ${decision.reason}` : "."}`;
            await endPo(tx, orgId, poId, "rejected", "rejected", decision.approverId, reason);
            return { go: false as const, outcome: "rejected" as const, reason };
          }
          // false if the order was cancelled meanwhile: then stop here.
          const approved = await approvePo(tx, orgId, poId, decision.approverId, false);
          return approved ? { go: true as const } : { go: false as const, outcome: "cancelled" as const, reason: "The order was no longer waiting for approval." };
        });
      });
      if (!after.go) {
        log("ended", { outcome: after.outcome });
        return { outcome: after.outcome, reason: after.reason };
      }
    }

    // 3. Record it as placed with the supplier; the due date comes from the
    //    supplier's lead time. (Sending the order itself, by email or phone,
    //    stays with the staff: see "Known limits" in NOTES.md.)
    const expected = await step.do("mark-sent", DB_STEP, () => this.withRun(envelope, (tx) => markSent(tx, orgId, poId)));
    log("sent", { expected });

    // 4. Wait for the delivery in rounds of 3 days. confirm_delivery ends the
    //    wait; each round without it adds a reminder to the order's history,
    //    which get_purchase_order, the dashboard and the PO card show.
    for (let round = 1; round <= MAX_REMINDERS; round++) {
      try {
        await step.waitForEvent(`wait-for-delivery-${round}`, { type: DELIVERY_EVENT, timeout: REMINDER_EVERY });
        log("received");
        return { outcome: "received" };
      } catch {
        // No delivery event this round. Check the order: received or
        // cancelled while we waited means the run is done.
      }
      const state = await step.do(`reminder-${round}`, DB_STEP, () =>
        this.withRun(envelope, async (tx) => {
          const po = await findPo(tx, orgId, { poId });
          if (!po || po.status !== "sent") return po?.status ?? "gone";
          await addHistory(
            tx,
            orgId,
            poId,
            "reminder",
            null,
            `${poRef(po.po_number)} has not been confirmed as delivered${expected ? ` (due ${expected})` : ""}. Call the supplier, or confirm the delivery if it has arrived.`,
            `reminder-${round}`,
          );
          return "sent";
        }),
      );
      if (state === "received") return { outcome: "received" };
      if (state !== "sent") return { outcome: "cancelled" };
    }
    log("overdue");
    return { outcome: "overdue", reason: `No delivery after ${MAX_REMINDERS} reminders. The order stays open as late.` };
  }
}
