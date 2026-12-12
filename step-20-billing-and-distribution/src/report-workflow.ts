// The SalesReportWorkflow, a durable job inside the same Worker that serves
// /mcp (declared in cloudflare.config.ts). Step 13 built it for year-end
// reports; step 14 lets it build a report over any run of months, for
// generate_sales_report, which clients with the Tasks extension see as a TASK.
//
// Durable execution in one picture:
//
//   start (count the orders)
//     ─ [range over 12 months] wait-for-confirmation (up to 1 day) ─ after-confirmation
//     ─ read-page-1 ─ pause ─ read-page-2 ─ … ─ compute-totals ─ save-report
//     ─ [year_end only] wait-for-approval (up to 7 days) ─ publish
//
// Each step.do("name", …) is a SAVED step: once it finishes, Cloudflare keeps
// its result. If the Worker crashes or is redeployed, the run starts run()
// again from the top, but every step that already finished returns its saved
// result instantly instead of running again. So:
//   - Step names never change between runs (they are built from the page
//     number, never from the time), or a saved result would not be found.
//   - Anything with an effect (a database write) happens INSIDE a step. Code
//     between steps may run again on every replay, so it only computes.
//   - A failed step is RETRIED, so each step is idempotent: its writes are
//     keyed by (company, run), and it gives the same result if it runs twice.
//
// Cancelling (tasks/cancel) TERMINATES the instance: Cloudflare runs no
// further step, and the cancel handler records the stage itself (tasks.ts).
//
// Tenant isolation and authority at run time: the run carries the step 07
// envelope (company, user, request). Every step that touches data re-checks
// in D1 who that user is NOW (they may have been removed since). After a wait
// (for a confirmation or an approval) the run checks again before going on.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { forTenant, type Tx } from "./db";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  approvalPayload,
  APPROVER_ROLE,
  buildReport,
  CONFIRM_ABOVE_MONTHS,
  CONFIRM_EVENT,
  CONFIRM_TIMEOUT,
  confirmPayload,
  countOrders,
  finishReport,
  foldPage,
  MAX_PAGES,
  mergeTotals,
  monthCount,
  noteConfirmed,
  notePageRead,
  noteStart,
  readPage,
  reportParams,
  runRow,
  saveReport,
  setStage,
  type ReportParams,
  type Stage,
  type Totals,
} from "./reports";
import { backgroundTenant, recheckEnvelope, type TenantEnvelope } from "./tenant";
import { linkToStarter } from "./telemetry";
import { planStopReason } from "./billing";

// Steps that read or write Neon: retried 3 times (5, 10, then 20 seconds
// apart) if the database is asleep or a connection drops; each try may take
// at most a minute.
const DB_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

// The reasons a run can stop, in words the model can pass on.
export const STARTER_REMOVED = "Stopped: the person who started this report is no longer a member of the company, so it was not published.";
export const APPROVER_NOT_ADMIN = "Refused: the person who approved this report is no longer a company admin, so it was not published. Another admin can start a new report.";
export const EXPIRED = "Expired: nobody approved the report within 7 days, so it was not published.";
// Step 14: the ways a long range report can end while it waits for a yes.
export const REMOVED_WHILE_WAITING = "Cancelled: the person who asked for this report was removed from the company while it waited for their confirmation, so nothing was read.";
export const DECLINED = "Cancelled: the report was not confirmed, so nothing was read.";
export const NOT_CONFIRMED_IN_TIME = "Cancelled: nobody confirmed the report within 1 day, so nothing was read.";

// What the run ends with (the instance's output).
export type ReportOutcome = { outcome: Stage; reason?: string };

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  // Runs `fn` in one transaction on the company's own database, after
  // re-checking in D1 who the starter is NOW. The tier (shared or enterprise)
  // comes from that re-check, never from the params.
  private async withRun<T>(envelope: TenantEnvelope, fn: (tx: Tx, starterRole: string | null) => Promise<T>): Promise<T> {
    const check = await recheckEnvelope(this.env.AUTH_DB, envelope);
    // The company no longer exists: there is nothing safe to write anywhere,
    // and retrying can't bring it back.
    if (!check.company) throw new NonRetryableError("The company no longer exists, so the report was stopped.");
    const tenant = backgroundTenant(envelope, { ...check, company: check.company }, "workflow:sales-report");
    return forTenant(this.env, tenant, (tx) => fn(tx, check.role));
  }

  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    // Check the params' shape before trusting them. A bad shape can't be
    // fixed by a retry, so fail at once.
    const parsed = reportParams.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The report's parameters are not valid.");
    const { runId, kind, period, envelope } = parsed.data;
    const orgId = envelope.orgId;
    // Step 17: link this run's trace to the tool call that started it.
    linkToStarter(envelope.trace, { "stockroom.org": orgId, "stockroom.request_id": envelope.requestId, "stockroom.run_id": runId });
    // Only a range report over a year asks first (year_end is always 12 months).
    const needsConfirmation = kind === "range" && monthCount(period) > CONFIRM_ABOVE_MONTHS;

    try {
      // 1. Start: the run must exist in THIS company and belong to THIS user,
      //    and the user must still be a member. Count the period's orders, for
      //    progress, then read, or wait for a confirmation.
      const started = await step.do("start", DB_STEP, () =>
        this.withRun(envelope, async (tx, role) => {
          const row = await runRow(tx, orgId, runId);
          if (!row || row.user_id !== envelope.userId || row.kind !== kind) throw new NonRetryableError("This run's record was not found in the company.");
          if (role === null) {
            await setStage(tx, orgId, runId, kind === "range" ? "cancelled" : "refused", STARTER_REMOVED);
            return { ok: false as const, reason: STARTER_REMOVED };
          }
          const planReason = await planStopReason(this.env, envelope, kind);
          if (planReason) {
            await setStage(tx, orgId, runId, kind === "range" ? "cancelled" : "refused", planReason);
            return { ok: false as const, reason: planReason };
          }
          const totalOrders = await countOrders(tx, orgId, period);
          await noteStart(tx, orgId, runId, totalOrders, needsConfirmation ? "awaiting_confirmation" : "reading");
          return { ok: true as const, totalOrders };
        }),
      );
      if (!started.ok) return { outcome: kind === "range" ? "cancelled" : "refused", reason: started.reason };

      // 2. Step 14: a range over a year waits for the starter's yes. The task
      //    shows input_required; tasks/update (or confirm_sales_report) sends
      //    the answer as this event, to this run only. Waiting uses no CPU.
      if (needsConfirmation) {
        let answer: { userId: string; confirmed: boolean } | null = null;
        try {
          const evt = await step.waitForEvent<{ userId: string; confirmed: boolean }>("wait-for-confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT });
          const payload = confirmPayload.safeParse(evt.payload);
          if (!payload.success) throw new NonRetryableError("The confirmation event had no answer.");
          answer = payload.data;
        } catch (err) {
          if (err instanceof NonRetryableError) throw err;
          answer = null; // the wait timed out
        }
        // Authority at run time: re-check NOW, after the wait, that the answer
        // came from the starter and that the starter is still a member.
        const outcome = await step.do("after-confirmation", DB_STEP, () =>
          this.withRun(envelope, async (tx, role) => {
            const reason =
              role === null ? REMOVED_WHILE_WAITING :
              answer === null ? NOT_CONFIRMED_IN_TIME :
              answer.userId !== envelope.userId ? REMOVED_WHILE_WAITING :
              !answer.confirmed ? DECLINED :
              null;
            if (reason) {
              await setStage(tx, orgId, runId, "cancelled", reason);
              return { go: false as const, reason };
            }
            await noteConfirmed(tx, orgId, runId);
            return { go: true as const };
          }),
        );
        if (!outcome.go) return { outcome: "cancelled", reason: outcome.reason };
      }

      // 3. Read the period's orders, one page per step. Each step returns only
      //    its page's totals and where the next page starts (small results).
      const pages: Totals[] = [];
      let after = 0;
      let ordersRead = 0;
      for (let page = 1; page <= MAX_PAGES; page++) {
        // ordersRead is computed from saved results only, so it is the same
        // on every replay.
        const result = await step.do(`read-page-${page}`, DB_STEP, () =>
          this.withRun(envelope, async (tx) => {
            // Step 20: a plan cancelled mid-run stops the report at its next page.
            const planReason = await planStopReason(this.env, envelope, kind);
            if (planReason) {
              await setStage(tx, orgId, runId, kind === "range" ? "cancelled" : "refused", planReason);
              return { stopped: planReason };
            }
            const { lines, lastOrderId, orderCount } = await readPage(tx, orgId, period, after);
            await notePageRead(tx, orgId, runId, page, ordersRead + orderCount);
            return { totals: foldPage(lines), lastOrderId, orderCount };
          }),
        );
        if ("stopped" in result) return { outcome: kind === "range" ? "cancelled" : "refused", reason: result.stopped };
        if (result.lastOrderId === null) break; // past the last page
        pages.push(result.totals);
        after = result.lastOrderId;
        ordersRead += result.orderCount;
        // A short, durable pause between pages: it spreads the load on the
        // shared database, and lets the model (and the widget) watch progress.
        await step.sleep(`pause-after-page-${page}`, "2 seconds");
      }

      // 4. Compute the report from the pages' totals. Pure maths, saved as a
      //    step so a replay never has to redo it.
      const report = await step.do("compute-totals", async () => buildReport(period, mergeTotals(pages)));

      // 5. Save it. A range report is now completed; a year-end report waits
      //    for approval. An UPDATE keyed by the run, so a retry writes the same
      //    report into the same row.
      const saved = await step.do("save-report", DB_STEP, () => this.withRun(envelope, (tx) => saveReport(tx, orgId, runId, report, kind)));
      if (kind === "range") {
        console.log(JSON.stringify({ org: orgId, user: envelope.userId, requestId: envelope.requestId, event: "report.finish", runId, stage: saved }));
        return { outcome: saved ?? "completed" };
      }
    } catch (err) {
      // A step ran out of retries (or could not run at all). Record why in the
      // run's row, so the status tools can say so, then let the run fail.
      const reason = `Failed: the report could not be built (${err instanceof Error ? err.message : "unknown error"}). Nothing was published.`;
      await step.do("record-failure", DB_STEP, () => this.withRun(envelope, (tx) => setStage(tx, orgId, runId, "failed", reason))).catch(() => {});
      throw err;
    }

    // 6. Year-end only: wait for a company admin's approval: approve_report
    //    sends this event to this run only. While it waits, the instance is
    //    "waiting": it is stored, not running, and uses no CPU, for up to 7 days.
    let approval: { approverId: string; approvedAt: Date };
    try {
      const evt = await step.waitForEvent<{ approverId: string }>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      const payload = approvalPayload.safeParse(evt.payload);
      if (!payload.success) throw new NonRetryableError("The approval event had no approver.");
      approval = { approverId: payload.data.approverId, approvedAt: evt.timestamp };
    } catch (err) {
      if (err instanceof NonRetryableError) throw err;
      // The wait timed out: nobody approved in time.
      await step.do("expire", DB_STEP, () => this.withRun(envelope, (tx) => setStage(tx, orgId, runId, "expired", EXPIRED)));
      return { outcome: "expired", reason: EXPIRED };
    }

    // 7. Publish, after re-checking authority NOW (not when the work began):
    //    the starter must still be a member, and the approver still an admin
    //    of THIS company. If either has lost the right, refuse with a reason.
    return step.do("publish", DB_STEP, async (): Promise<ReportOutcome> => {
      const approver = await recheckEnvelope(this.env.AUTH_DB, { ...envelope, userId: approval.approverId });
      return this.withRun(envelope, async (tx, starterRole) => {
        // Step 20: nothing is published on a plan the company no longer has.
        const reason = starterRole === null ? STARTER_REMOVED : approver.role !== APPROVER_ROLE ? APPROVER_NOT_ADMIN : await planStopReason(this.env, envelope, kind);
        const stage = await finishReport(
          tx,
          orgId,
          runId,
          reason ? { publish: false, reason } : { publish: true, approverId: approval.approverId, approvedAt: approval.approvedAt },
        );
        console.log(JSON.stringify({ org: orgId, user: envelope.userId, requestId: envelope.requestId, event: "report.finish", runId, stage }));
        return reason ? { outcome: stage ?? "refused", reason } : { outcome: stage ?? "published" };
      });
    });
  }
}
