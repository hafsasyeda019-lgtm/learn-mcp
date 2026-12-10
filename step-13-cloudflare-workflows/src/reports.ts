// Step 13: year-end sales reports, built by a Cloudflare Workflow.
//
// This file holds everything the Workflow (report-workflow.ts) and the three
// tools (index.ts) share:
//   - the Workflow's params, with the tenant envelope;
//   - the report's maths, as plain functions (foldPage, mergeTotals,
//     buildReport), so they are easy to test and give the same answer every
//     time they run;
//   - the database parts, each keyed by (company, run), so a retried step
//     writes the same one row again instead of a second one;
//   - what get_report_status returns.
//
// Why the steps pass TOTALS, not rows: each step's result is saved by
// Cloudflare and has a size limit, so a "read a page" step returns only the
// small totals for its page (a few dozen numbers), never the raw sales rows.
import { z } from "zod";
import type { Tx } from "./db";
import type { TenantContext } from "./tenant";

// ---- Limits and names.

// Orders per "read a page" step. Small pages keep each step short, so a retry
// redoes little work.
export const PAGE_SIZE = 100;
// A safety stop: at most this many pages (100,000 orders) per report. Each page
// is two steps (read + pause), well under a Workflow's step limit.
export const MAX_PAGES = 1_000;
// The event the approval step waits for, and how long it waits.
export const APPROVAL_EVENT = "report-approved";
export const APPROVAL_TIMEOUT = "7 days";
// Who may approve (the step 04 role).
export const APPROVER_ROLE = "admin";
// How many products and customers the finished report ranks.
export const TOP_N = 10;

export const STAGES = ["queued", "reading", "computing", "awaiting_approval", "published", "refused", "expired", "failed"] as const;
export type Stage = (typeof STAGES)[number];
const FINAL_STAGES: readonly Stage[] = ["published", "refused", "expired", "failed"];
export const isFinal = (stage: Stage) => FINAL_STAGES.includes(stage);

// ---- The Workflow's params: what start_sales_report passes to the run.
// The company and user come from the verified token (the step 07 envelope),
// never from tool input. The Workflow checks this shape before it trusts it.
export const reportParams = z.object({
  v: z.literal(1),
  runId: z.uuid(),
  year: z.number().int().min(2000).max(2100),
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
});
export type ReportParams = z.infer<typeof reportParams>;

// What approve_report sends with the event: who approved. The Workflow
// re-checks this person's role right before it publishes.
export const approvalPayload = z.object({ approverId: z.string().min(1) });
export type ApprovalPayload = z.infer<typeof approvalPayload>;

// ---- The maths. Money is counted in whole cents (integers), so adding pages
// together never picks up floating-point dust.

interface Bucket {
  orders: number;
  units: number;
  cents: number;
}
// The totals for one page (or, after merging, for the whole year).
export interface Totals {
  orders: number;
  cents: number;
  months: Record<string, Bucket>; // "01" to "12"
  products: Record<string, Bucket>;
  customers: Record<string, Bucket>;
}

// One order line, as readPage returns it.
export interface Line {
  order_id: number;
  month: string; // "01" to "12"
  product: string;
  customer: string;
  units: number;
  cents: number;
}

export const emptyTotals = (): Totals => ({ orders: 0, cents: 0, months: {}, products: {}, customers: {} });

function add(map: Record<string, Bucket>, key: string, units: number, cents: number, newOrder: boolean) {
  const b = (map[key] ??= { orders: 0, units: 0, cents: 0 });
  b.units += units;
  b.cents += cents;
  if (newOrder) b.orders += 1;
}

// Totals for one page of order lines. An order counts once per month,
// product and customer, however many lines it has.
export function foldPage(lines: Line[]): Totals {
  const t = emptyTotals();
  const seen = { order: new Set<number>(), product: new Set<string>() };
  for (const l of lines) {
    const firstLineOfOrder = !seen.order.has(l.order_id);
    seen.order.add(l.order_id);
    const productKey = `${l.order_id}|${l.product}`;
    const firstOfProduct = !seen.product.has(productKey);
    seen.product.add(productKey);
    if (firstLineOfOrder) t.orders += 1;
    t.cents += l.cents;
    add(t.months, l.month, l.units, l.cents, firstLineOfOrder);
    add(t.customers, l.customer, l.units, l.cents, firstLineOfOrder);
    add(t.products, l.product, l.units, l.cents, firstOfProduct);
  }
  return t;
}

// Adds pages together. Orders never span pages (pages are cut by order), so
// the counts simply add up.
export function mergeTotals(pages: Totals[]): Totals {
  const t = emptyTotals();
  for (const p of pages) {
    t.orders += p.orders;
    t.cents += p.cents;
    for (const [field, map] of [["months", p.months], ["products", p.products], ["customers", p.customers]] as const) {
      for (const [k, b] of Object.entries(map)) {
        const into = (t[field][k] ??= { orders: 0, units: 0, cents: 0 });
        into.orders += b.orders;
        into.units += b.units;
        into.cents += b.cents;
      }
    }
  }
  return t;
}

const money = (cents: number) => Math.round(cents) / 100;

export const reportSchema = z.object({
  year: z.number().int(),
  orders: z.number().int().describe("Orders placed in the year."),
  revenue: z.number().describe("Revenue for the year, in the company's currency."),
  average_order_value: z.number().describe("Revenue divided by orders (0 when there are none)."),
  months: z.array(z.object({ month: z.string(), orders: z.number().int(), revenue: z.number() })).describe("All twelve months, January first."),
  top_products: z.array(z.object({ product: z.string(), units: z.number().int(), revenue: z.number() })).describe(`Up to ${TOP_N} products by revenue.`),
  top_customers: z.array(z.object({ customer: z.string(), orders: z.number().int(), revenue: z.number() })).describe(`Up to ${TOP_N} customers by revenue.`),
});
export type Report = z.infer<typeof reportSchema>;

// The finished report: small enough to save in one row and to show the model.
export function buildReport(year: number, t: Totals): Report {
  const ranked = (map: Record<string, Bucket>) =>
    Object.entries(map).sort(([ak, a], [bk, b]) => b.cents - a.cents || ak.localeCompare(bk)).slice(0, TOP_N);
  return {
    year,
    orders: t.orders,
    revenue: money(t.cents),
    average_order_value: t.orders ? money(t.cents / t.orders) : 0,
    months: Array.from({ length: 12 }, (_, i) => {
      const m = String(i + 1).padStart(2, "0");
      const b = t.months[m];
      return { month: `${year}-${m}`, orders: b?.orders ?? 0, revenue: money(b?.cents ?? 0) };
    }),
    top_products: ranked(t.products).map(([product, b]) => ({ product, units: b.units, revenue: money(b.cents) })),
    top_customers: ranked(t.customers).map(([customer, b]) => ({ customer, orders: b.orders, revenue: money(b.cents) })),
  };
}

// ---- The database parts. Every query names the company (org_id) as well as
// the run, and runs inside forTenant, so row-level security applies too.

// start_sales_report records the run BEFORE it starts the Workflow, so the run
// always has an owner the other tools can check.
export async function recordReport(tx: Tx, tenant: Pick<TenantContext, "orgId" | "userId">, runId: string, year: number): Promise<void> {
  await tx.query(`INSERT INTO reports (org_id, run_id, user_id, year) VALUES ($1, $2, $3, $4)`, [tenant.orgId, runId, tenant.userId, year]);
}

// Moves a run that is not finished yet to a new stage. A run that is already
// finished is left alone, so a late retry can never undo an ending.
export async function setStage(tx: Tx, orgId: string, runId: string, stage: Stage, reason: string | null = null): Promise<Stage | undefined> {
  const rows = await tx.query<{ stage: Stage }>(
    `UPDATE reports SET stage = $3, outcome_reason = COALESCE($4, outcome_reason), updated_at = now()
     WHERE org_id = $1 AND run_id = $2 AND stage NOT IN ('published', 'refused', 'expired', 'failed')
     RETURNING stage`,
    [orgId, runId, stage, reason],
  );
  return rows[0]?.stage;
}

// The run's row as the Workflow sees it (its owner and where it is).
export async function runRow(tx: Tx, orgId: string, runId: string): Promise<{ user_id: string; year: number; stage: Stage } | undefined> {
  const rows = await tx.query<{ user_id: string; year: number; stage: Stage }>(
    `SELECT user_id, year, stage FROM reports WHERE org_id = $1 AND run_id = $2`,
    [orgId, runId],
  );
  return rows[0];
}

// One page of the year's order lines, after the given order id (keyset
// paging: the same page every time it runs, so a retry reads the same rows).
export async function readPage(tx: Tx, orgId: string, year: number, afterOrderId: number, pageSize = PAGE_SIZE): Promise<{ lines: Line[]; lastOrderId: number | null; orderCount: number }> {
  const lines = await tx.query<Line>(
    `WITH page AS (
       SELECT o.org_id, o.order_id, o.order_date, o.customer_id
       FROM orders o
       WHERE o.org_id = $1
         AND o.order_date >= make_date($2, 1, 1) AND o.order_date < make_date($2 + 1, 1, 1)
         AND o.order_id > $3
       ORDER BY o.order_id
       LIMIT $4
     )
     SELECT pg.order_id, to_char(pg.order_date, 'MM') AS month, p.name AS product, c.name AS customer,
            i.quantity::int AS units, round(i.quantity * i.unit_price * 100)::int AS cents
     FROM page pg
     JOIN order_items i ON i.org_id = pg.org_id AND i.order_id = pg.order_id
     JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
     JOIN customers c   ON c.org_id = pg.org_id AND c.customer_id = pg.customer_id
     ORDER BY pg.order_id, p.name`,
    [orgId, year, afterOrderId, pageSize],
  );
  const ids = [...new Set(lines.map((l) => l.order_id))];
  return { lines, lastOrderId: ids.length ? Math.max(...ids) : null, orderCount: ids.length };
}

// Progress for get_report_status. GREATEST keeps it from going backwards if an
// earlier page's step is retried late.
export async function notePageRead(tx: Tx, orgId: string, runId: string, page: number): Promise<void> {
  await tx.query(
    `UPDATE reports SET pages_read = GREATEST(pages_read, $3), updated_at = now()
     WHERE org_id = $1 AND run_id = $2 AND stage = 'reading'`,
    [orgId, runId, page],
  );
}

// Saves the finished report and starts waiting for approval. Running it twice
// writes the same report into the same row.
export async function saveReport(tx: Tx, orgId: string, runId: string, report: Report): Promise<void> {
  await tx.query(
    `UPDATE reports SET report = $3::jsonb, stage = 'awaiting_approval', updated_at = now()
     WHERE org_id = $1 AND run_id = $2 AND stage IN ('reading', 'computing', 'awaiting_approval')`,
    [orgId, runId, JSON.stringify(report)],
  );
}

// The last step: publish, or refuse with a reason. Only a run that is waiting
// for approval changes; if this step is retried after it already worked, the
// UPDATE matches nothing and the run's current stage is returned instead.
export async function finishReport(
  tx: Tx,
  orgId: string,
  runId: string,
  outcome: { publish: true; approverId: string; approvedAt: Date } | { publish: false; reason: string },
): Promise<Stage | undefined> {
  const rows = outcome.publish
    ? await tx.query<{ stage: Stage }>(
        `UPDATE reports SET stage = 'published', approved_by = $3, approved_at = $4, published_at = now(), updated_at = now()
         WHERE org_id = $1 AND run_id = $2 AND stage = 'awaiting_approval' RETURNING stage`,
        [orgId, runId, outcome.approverId, outcome.approvedAt.toISOString()],
      )
    : await tx.query<{ stage: Stage }>(
        `UPDATE reports SET stage = 'refused', outcome_reason = $3, updated_at = now()
         WHERE org_id = $1 AND run_id = $2 AND stage = 'awaiting_approval' RETURNING stage`,
        [orgId, runId, outcome.reason],
      );
  return rows[0]?.stage ?? (await runRow(tx, orgId, runId))?.stage;
}

// ---- What the status and approval tools read: a run in the CALLER'S company.
// Any member may check their company's runs (an admin needs to see a report
// before approving it); a run in another company is simply not found.

export interface ReportRow {
  run_id: string;
  user_id: string;
  year: number;
  stage: Stage;
  pages_read: number;
  report: Report | null;
  approved_by: string | null;
  outcome_reason: string | null;
  created_at: string;
}

export async function findReport(tx: Tx, tenant: Pick<TenantContext, "orgId" | "userId">, runId?: string): Promise<ReportRow | undefined> {
  const rows = await tx.query<ReportRow>(
    `SELECT run_id, user_id, year, stage, pages_read, report, approved_by, outcome_reason, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
     FROM reports
     WHERE org_id = $1 AND ($2::uuid IS NOT NULL AND run_id = $2::uuid OR $2::uuid IS NULL AND user_id = $3)
     ORDER BY created_at DESC LIMIT 1`,
    [tenant.orgId, runId ?? null, tenant.userId],
  );
  return rows[0];
}

// ---- get_report_status's answer: small on purpose. The status, the stage,
// a plain error and next step, and (once saved) the report's headline figures.

export const WORKFLOW_STATUSES = ["queued", "running", "paused", "errored", "terminated", "complete", "waiting", "waitingForPause", "rollingBack", "unknown"] as const;

export const reportStatus = z.object({
  run_id: z.string(),
  year: z.number().int(),
  stage: z.enum(STAGES).describe("Where the run is: queued, reading, computing, awaiting_approval, or the end: published, refused, expired or failed."),
  workflow_status: z.enum(WORKFLOW_STATUSES).describe("The Workflow instance's own status from Cloudflare (waiting = paused for the approval, using no CPU)."),
  pages_read: z.number().int().describe(`Pages of up to ${PAGE_SIZE} orders read so far.`),
  started_by_you: z.boolean(),
  finished: z.boolean(),
  error: z.string().nullable().describe("Why the run failed, was refused or expired; null otherwise."),
  next_step: z.string().describe("What to do now."),
  report: reportSchema.nullable().describe("The report, once it is saved (from stage awaiting_approval on); null before."),
});
export type ReportStatus = z.infer<typeof reportStatus>;

const NEXT: Record<Stage, string> = {
  queued: "The run is starting. Wait a few seconds and call get_report_status again.",
  reading: "The orders are being read page by page. Wait a few seconds and call get_report_status again.",
  computing: "The totals are being computed. Wait a few seconds and call get_report_status again.",
  awaiting_approval: "The report is ready and waits for a company admin's approval. An admin can call approve_report with this run_id (within 7 days).",
  published: "The report is published. Nothing else to do.",
  refused: "The report was not published. Start a new report with start_sales_report if it is still needed.",
  expired: "Nobody approved the report within 7 days, so it was not published. Start a new report with start_sales_report.",
  failed: "The run stopped after its retries. Start a new report with start_sales_report; the old run changed nothing.",
};

// Combines the run's row (ours, in Neon) with the instance's status (Cloudflare's).
// If Cloudflare says the instance errored but no step could record it, the
// run is reported as failed, with the error, rather than "still reading".
export function toStatus(row: ReportRow, workflow: { status: string; error?: { message: string } }, callerId: string): ReportStatus {
  const workflowStatus = (WORKFLOW_STATUSES as readonly string[]).includes(workflow.status) ? (workflow.status as ReportStatus["workflow_status"]) : "unknown";
  const crashed = (workflowStatus === "errored" || workflowStatus === "terminated") && !isFinal(row.stage);
  const stage: Stage = crashed ? "failed" : row.stage;
  const error = crashed
    ? `The run stopped at the "${row.stage}" stage: ${workflow.error?.message ?? "it was stopped"}.`
    : ["refused", "expired", "failed"].includes(stage)
      ? row.outcome_reason
      : null;
  return {
    run_id: row.run_id,
    year: row.year,
    stage,
    workflow_status: workflowStatus,
    pages_read: row.pages_read,
    started_by_you: row.user_id === callerId,
    finished: isFinal(stage),
    error,
    next_step: NEXT[stage],
    report: row.report,
  };
}

export function statusText(s: ReportStatus): string {
  const lines = [`Report ${s.run_id} for ${s.year}: ${s.stage.replace("_", " ")}${s.pages_read ? ` (${s.pages_read} page(s) of orders read)` : ""}.`];
  if (s.error) lines.push(`Reason: ${s.error}`);
  if (s.report) {
    const r = s.report;
    const best = r.months.reduce((a, b) => (b.revenue > a.revenue ? b : a), r.months[0]);
    lines.push(
      `${r.orders} orders, revenue ${r.revenue.toFixed(2)}, average order ${r.average_order_value.toFixed(2)}.` +
        (r.orders ? ` Best month ${best.month} (${best.revenue.toFixed(2)}).` : ""),
    );
    if (r.top_products.length) lines.push(`Top products: ${r.top_products.slice(0, 3).map((p) => `${p.product} (${p.revenue.toFixed(2)})`).join(", ")}.`);
    if (r.top_customers.length) lines.push(`Top customers: ${r.top_customers.slice(0, 3).map((c) => `${c.customer} (${c.revenue.toFixed(2)})`).join(", ")}.`);
  }
  lines.push(s.next_step);
  return lines.join("\n");
}
