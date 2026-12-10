// Step 13: the SalesReportWorkflow, a durable job inside the same Worker that
// serves /mcp (declared in cloudflare.config.ts, started by start_sales_report).
//
// Durable execution in one picture:
//
//   start ─ read-page-1 ─ pause ─ read-page-2 ─ … ─ compute-totals ─ save-report
//         ─ wait-for-approval (up to 7 days, no CPU) ─ publish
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
// Tenant isolation and authority at run time: the run carries the step 07
// envelope (company, user, request). Every step that touches data re-checks
// in D1 who that user is NOW (they may have been removed since), and the
// publish step re-checks BOTH the person who started the run and the admin
// who approved it, right before it publishes.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { forTenant, type Tx } from "./db";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  approvalPayload,
  APPROVER_ROLE,
  buildReport,
  finishReport,
  foldPage,
  MAX_PAGES,
  mergeTotals,
  notePageRead,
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
    const { runId, year, envelope } = parsed.data;
    const orgId = envelope.orgId;

    try {
      // 1. Start: the run must exist in THIS company and belong to THIS user,
      //    and the user must still be a member.
      const started = await step.do("start", DB_STEP, () =>
        this.withRun(envelope, async (tx, role) => {
          const row = await runRow(tx, orgId, runId);
          if (!row || row.user_id !== envelope.userId || row.year !== year) throw new NonRetryableError("This run's record was not found in the company.");
          if (role === null) {
            await setStage(tx, orgId, runId, "refused", STARTER_REMOVED);
            return false;
          }
          await setStage(tx, orgId, runId, "reading");
          return true;
        }),
      );
      if (!started) return { outcome: "refused", reason: STARTER_REMOVED };

      // 2. Read the year's orders, one page per step. Each step returns only
      //    its page's totals and where the next page starts (small results).
      const pages: Totals[] = [];
      let after = 0;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const result = await step.do(`read-page-${page}`, DB_STEP, () =>
          this.withRun(envelope, async (tx) => {
            const { lines, lastOrderId } = await readPage(tx, orgId, year, after);
            await notePageRead(tx, orgId, runId, page);
            return { totals: foldPage(lines), lastOrderId };
          }),
        );
        if (result.lastOrderId === null) break; // past the last page
        pages.push(result.totals);
        after = result.lastOrderId;
        // A short, durable pause between pages: it spreads the load on the
        // shared database, and lets the model watch progress. A sleeping run
        // uses no CPU and survives a redeploy.
        await step.sleep(`pause-after-page-${page}`, "2 seconds");
      }

      // 3. Compute the report from the pages' totals. Pure maths, saved as a
      //    step so a replay never has to redo it.
      const report = await step.do("compute-totals", async () => buildReport(year, mergeTotals(pages)));

      // 4. Save it and start waiting for approval. An UPDATE keyed by the run,
      //    so a retry writes the same report into the same row.
      await step.do("save-report", DB_STEP, () => this.withRun(envelope, (tx) => saveReport(tx, orgId, runId, report)));
    } catch (err) {
      // A step ran out of retries (or could not run at all). Record why in the
      // run's row, so get_report_status can say so, then let the run fail.
      const reason = `Failed: the report could not be built (${err instanceof Error ? err.message : "unknown error"}). Nothing was published.`;
      await step.do("record-failure", DB_STEP, () => this.withRun(envelope, (tx) => setStage(tx, orgId, runId, "failed", reason))).catch(() => {});
      throw err;
    }

    // 5. Wait for a company admin's approval: approve_report sends this event
    //    to this run only. While it waits, the instance is "waiting": it is
    //    stored, not running, and uses no CPU, for up to 7 days.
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

    // 6. Publish, after re-checking authority NOW (not when the work began):
    //    the starter must still be a member, and the approver still an admin
    //    of THIS company. If either has lost the right, refuse with a reason.
    return step.do("publish", DB_STEP, async (): Promise<ReportOutcome> => {
      const approver = await recheckEnvelope(this.env.AUTH_DB, { ...envelope, userId: approval.approverId });
      return this.withRun(envelope, async (tx, starterRole) => {
        const reason = starterRole === null ? STARTER_REMOVED : approver.role !== APPROVER_ROLE ? APPROVER_NOT_ADMIN : null;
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
