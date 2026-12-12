// Sales reports, built by a Cloudflare Workflow (step 13), now over any run
// of months and exposed as MCP tasks (step 14).
//
// This file holds everything the Workflow (report-workflow.ts), the tools
// (index.ts) and the Tasks extension (tasks.ts) share:
//   - the Workflow's params, with the tenant envelope;
//   - the period a report covers (a run of months);
//   - the report's maths, as plain functions (foldPage, mergeTotals,
//     buildReport), so they are easy to test and give the same answer every
//     time they run;
//   - the database parts, each keyed by (company, run), so a retried step
//     writes the same one row again instead of a second one;
//   - what get_report_status returns.
//
// Two kinds of report run on the same Workflow (migration 013):
//   year_end  start_sales_report (step 13): one calendar year, then a
//             company admin approves it, then it is published.
//   range     generate_sales_report (step 14): any months, delivered to the
//             person who asked as an MCP task. Nothing is published, so no
//             approval; a range over a year asks that person to confirm first.
//
// Why the steps pass TOTALS, not rows: each step's result is saved by
// Cloudflare and has a size limit, so a "read a page" step returns only the
// small totals for its page (a few dozen numbers), never the raw sales rows.
import { z } from "zod";
import type { Tx } from "./db";
import type { TenantContext } from "./tenant";
import { traceRefSchema } from "./telemetry";

// ---- Limits and names.

// Orders per "read a page" step. Small pages keep each step short, so a retry
// redoes little work.
export const PAGE_SIZE = 100;
// A safety stop: at most this many pages (100,000 orders) per report. Each page
// is two steps (read + pause), well under a Workflow's step limit.
export const MAX_PAGES = 1_000;
// The event the approval step waits for, and how long it waits (year_end).
export const APPROVAL_EVENT = "report-approved";
export const APPROVAL_TIMEOUT = "7 days";
// Who may approve (the step 04 role).
export const APPROVER_ROLE = "admin";
// How many products and customers the finished report ranks.
export const TOP_N = 10;

// Step 14: a range report longer than this many months asks the starter to
// confirm before it reads anything (the task's input_required status).
export const CONFIRM_ABOVE_MONTHS = 12;
// The longest range a report may cover at all.
export const MAX_RANGE_MONTHS = 36;
// The event the confirmation step waits for, and how long it waits.
export const CONFIRM_EVENT = "size-confirmed";
export const CONFIRM_TIMEOUT = "1 day";

export const STAGES = [
  "queued",
  "awaiting_confirmation",
  "reading",
  "computing",
  "awaiting_approval",
  "completed",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
] as const;
export type Stage = (typeof STAGES)[number];
// A run in one of these stages has ended and is never changed again.
export const FINAL_STAGES: readonly Stage[] = ["completed", "published", "refused", "expired", "failed", "cancelled"];
export const isFinal = (stage: Stage) => FINAL_STAGES.includes(stage);

export const REPORT_KINDS = ["year_end", "range"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

// ---- The period: a run of whole months, "YYYY-MM" to "YYYY-MM" (both included).

export const MONTH = z.string().regex(/^(20\d\d|2100)-(0[1-9]|1[0-2])$/, "Use the form YYYY-MM, for example 2026-03.");
export interface Period {
  from: string; // "2026-01"
  to: string; // "2026-12"
}

const monthIndex = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
const monthAt = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;

export const yearPeriod = (year: number): Period => ({ from: `${year}-01`, to: `${year}-12` });
// How many months the period covers (Jan to Dec = 12).
export const monthCount = (p: Period) => monthIndex(p.to) - monthIndex(p.from) + 1;
// Every month in the period, in order.
export const monthsOf = (p: Period) => Array.from({ length: monthCount(p) }, (_, i) => monthAt(monthIndex(p.from) + i));
// The dates the SQL uses: the first day of the first month, and the first day
// AFTER the last month (so "< to" never misses the last day of a month).
export const periodDates = (p: Period) => ({ fromDate: `${p.from}-01`, toDateExclusive: `${monthAt(monthIndex(p.to) + 1)}-01` });
// The calendar year, when the period is exactly one; otherwise null.
export const yearOf = (p: Period) => (p.from.endsWith("-01") && p.to === `${p.from.slice(0, 4)}-12` ? Number(p.from.slice(0, 4)) : null);

// ---- The Workflow's params: what the tools pass to the run.
// The company and user come from the verified token (the step 07 envelope),
// never from tool input. The Workflow checks this shape before it trusts it.
export const reportParams = z.object({
  v: z.literal(2),
  runId: z.uuid(),
  kind: z.enum(REPORT_KINDS),
  period: z.object({ from: MONTH, to: MONTH }).refine((p) => monthIndex(p.from) <= monthIndex(p.to), "from must not be after to"),
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1), trace: traceRefSchema.optional() }),
});
export type ReportParams = z.infer<typeof reportParams>;

// What approve_report sends with the event: who approved. The Workflow
// re-checks this person's role right before it publishes.
export const approvalPayload = z.object({ approverId: z.string().min(1) });
export type ApprovalPayload = z.infer<typeof approvalPayload>;

// Step 14: what tasks/update sends with the confirmation event: who answered
// and their answer. The Workflow checks it is the starter, and re-checks that
// the starter is still a member, before it reads anything.
export const confirmPayload = z.object({ userId: z.string().min(1), confirmed: z.boolean() });
export type ConfirmPayload = z.infer<typeof confirmPayload>;

// ---- The maths. Money is counted in whole cents (integers), so adding pages
// together never picks up floating-point dust.

interface Bucket {
  orders: number;
  units: number;
  cents: number;
}
// The totals for one page (or, after merging, for the whole period).
export interface Totals {
  orders: number;
  cents: number;
  months: Record<string, Bucket>; // "2026-01" ...
  products: Record<string, Bucket>;
  customers: Record<string, Bucket>;
}

// One order line, as readPage returns it.
export interface Line {
  order_id: number;
  month: string; // "2026-01"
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
  year: z.number().int().nullable().describe("The calendar year, when the report covers exactly one; null for other ranges."),
  from_month: z.string().describe("The first month covered (YYYY-MM)."),
  to_month: z.string().describe("The last month covered (YYYY-MM)."),
  orders: z.number().int().describe("Orders placed in the period."),
  revenue: z.number().describe("Revenue for the period, in the company's currency."),
  average_order_value: z.number().describe("Revenue divided by orders (0 when there are none)."),
  months: z.array(z.object({ month: z.string(), orders: z.number().int(), revenue: z.number() })).describe("Every month of the period, oldest first."),
  top_products: z.array(z.object({ product: z.string(), units: z.number().int(), revenue: z.number() })).describe(`Up to ${TOP_N} products by revenue.`),
  top_customers: z.array(z.object({ customer: z.string(), orders: z.number().int(), revenue: z.number() })).describe(`Up to ${TOP_N} customers by revenue.`),
});
export type Report = z.infer<typeof reportSchema>;

// The finished report: small enough to save in one row and to show the model.
export function buildReport(period: Period, t: Totals): Report {
  const ranked = (map: Record<string, Bucket>) =>
    Object.entries(map).sort(([ak, a], [bk, b]) => b.cents - a.cents || ak.localeCompare(bk)).slice(0, TOP_N);
  return {
    year: yearOf(period),
    from_month: period.from,
    to_month: period.to,
    orders: t.orders,
    revenue: money(t.cents),
    average_order_value: t.orders ? money(t.cents / t.orders) : 0,
    months: monthsOf(period).map((month) => {
      const b = t.months[month];
      return { month, orders: b?.orders ?? 0, revenue: money(b?.cents ?? 0) };
    }),
    top_products: ranked(t.products).map(([product, b]) => ({ product, units: b.units, revenue: money(b.cents) })),
    top_customers: ranked(t.customers).map(([customer, b]) => ({ customer, orders: b.orders, revenue: money(b.cents) })),
  };
}

// ---- The database parts. Every query names the company (org_id) as well as
// the run, and runs inside forTenant, so row-level security applies too.

// The tools record the run BEFORE they start the Workflow, so the run always
// has an owner the other tools (and tasks/get) can check.
export async function recordReport(tx: Tx, tenant: Pick<TenantContext, "orgId" | "userId">, runId: string, kind: ReportKind, period: Period): Promise<void> {
  const { fromDate } = periodDates(period);
  await tx.query(
    `INSERT INTO reports (org_id, run_id, user_id, kind, year, from_month, to_month)
     VALUES ($1, $2, $3, $4, $5, $6::date, ($7 || '-01')::date)`,
    [tenant.orgId, runId, tenant.userId, kind, yearOf(period), fromDate, period.to],
  );
}

// Moves a run that is not finished yet to a new stage. A run that is already
// finished is left alone, so a late retry (or a late cancel) can never undo
// an ending. Returns the new stage, or undefined when nothing changed.
export async function setStage(tx: Tx, orgId: string, runId: string, stage: Stage, reason: string | null = null): Promise<Stage | undefined> {
  const rows = await tx.query<{ stage: Stage }>(
    `UPDATE reports SET stage = $3, outcome_reason = COALESCE($4, outcome_reason), updated_at = now()
     WHERE org_id = $1 AND run_id = $2 AND NOT (stage = ANY($5::text[]))
     RETURNING stage`,
    [orgId, runId, stage, reason, FINAL_STAGES],
  );
  return rows[0]?.stage;
}

// The run's row as the Workflow sees it (its owner and where it is).
export async function runRow(tx: Tx, orgId: string, runId: string): Promise<{ user_id: string; kind: ReportKind; stage: Stage } | undefined> {
  const rows = await tx.query<{ user_id: string; kind: ReportKind; stage: Stage }>(
    `SELECT user_id, kind, stage FROM reports WHERE org_id = $1 AND run_id = $2`,
    [orgId, runId],
  );
  return rows[0];
}

// Step 14: how many orders the period has, counted once when the run starts,
// so progress can be shown as "300 of 450 orders".
export async function countOrders(tx: Tx, orgId: string, period: Period): Promise<number> {
  const { fromDate, toDateExclusive } = periodDates(period);
  const rows = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date`,
    [orgId, fromDate, toDateExclusive],
  );
  return rows[0]?.n ?? 0;
}

// The run has started: note the order count, and either start reading or
// (a long range) wait for the starter to confirm.
export async function noteStart(tx: Tx, orgId: string, runId: string, totalOrders: number, next: "reading" | "awaiting_confirmation"): Promise<void> {
  await tx.query(
    `UPDATE reports SET total_orders = $3, stage = $4, updated_at = now()
     WHERE org_id = $1 AND run_id = $2 AND stage = 'queued'`,
    [orgId, runId, totalOrders, next],
  );
}

// The starter said yes: start reading. Only a run that is still waiting moves.
export async function noteConfirmed(tx: Tx, orgId: string, runId: string): Promise<void> {
  await tx.query(
    `UPDATE reports SET stage = 'reading', confirmed_at = COALESCE(confirmed_at, now()), updated_at = now()
     WHERE org_id = $1 AND run_id = $2 AND stage = 'awaiting_confirmation'`,
    [orgId, runId],
  );
}

// One page of the period's order lines, after the given order id (keyset
// paging: the same page every time it runs, so a retry reads the same rows).
export async function readPage(tx: Tx, orgId: string, period: Period, afterOrderId: number, pageSize = PAGE_SIZE): Promise<{ lines: Line[]; lastOrderId: number | null; orderCount: number }> {
  const { fromDate, toDateExclusive } = periodDates(period);
  const lines = await tx.query<Line>(
    `WITH page AS (
       SELECT o.org_id, o.order_id, o.order_date, o.customer_id
       FROM orders o
       WHERE o.org_id = $1
         AND o.order_date >= $2::date AND o.order_date < $3::date
         AND o.order_id > $4
       ORDER BY o.order_id
       LIMIT $5
     )
     SELECT pg.order_id, to_char(pg.order_date, 'YYYY-MM') AS month, p.name AS product, c.name AS customer,
            i.quantity::int AS units, round(i.quantity * i.unit_price * 100)::int AS cents
     FROM page pg
     JOIN order_items i ON i.org_id = pg.org_id AND i.order_id = pg.order_id
     JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
     JOIN customers c   ON c.org_id = pg.org_id AND c.customer_id = pg.customer_id
     ORDER BY pg.order_id, p.name`,
    [orgId, fromDate, toDateExclusive, afterOrderId, pageSize],
  );
  const ids = [...new Set(lines.map((l) => l.order_id))];
  return { lines, lastOrderId: ids.length ? Math.max(...ids) : null, orderCount: ids.length };
}

// Progress for get_report_status and tasks/get. GREATEST keeps it from going
// backwards if an earlier page's step is retried late.
export async function notePageRead(tx: Tx, orgId: string, runId: string, page: number, ordersRead: number): Promise<void> {
  await tx.query(
    `UPDATE reports SET pages_read = GREATEST(pages_read, $3), orders_read = GREATEST(orders_read, $4), updated_at = now()
     WHERE org_id = $1 AND run_id = $2 AND stage = 'reading'`,
    [orgId, runId, page, ordersRead],
  );
}

// Saves the finished report. A year-end report then waits for approval; a
// range report is done (completed). Running it twice writes the same report
// into the same row; a run that was cancelled meanwhile is left alone.
export async function saveReport(tx: Tx, orgId: string, runId: string, report: Report, kind: ReportKind): Promise<Stage | undefined> {
  const next: Stage = kind === "range" ? "completed" : "awaiting_approval";
  const rows = await tx.query<{ stage: Stage }>(
    `UPDATE reports SET report = $3::jsonb, stage = $4, updated_at = now()
     WHERE org_id = $1 AND run_id = $2 AND stage IN ('reading', 'computing', $4)
     RETURNING stage`,
    [orgId, runId, JSON.stringify(report), next],
  );
  return rows[0]?.stage ?? (await runRow(tx, orgId, runId))?.stage;
}

// The last step of a year-end report: publish, or refuse with a reason. Only
// a run that is waiting for approval changes; if this step is retried after
// it already worked, the UPDATE matches nothing and the run's current stage
// is returned instead.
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

// ---- What the status tools and tasks/get read: a run in the CALLER'S company.
// A run in another company is simply not found.

export interface ReportRow {
  run_id: string;
  user_id: string;
  kind: ReportKind;
  year: number | null;
  from_month: string; // YYYY-MM
  to_month: string; // YYYY-MM
  stage: Stage;
  pages_read: number;
  orders_read: number;
  total_orders: number | null;
  report: Report | null;
  approved_by: string | null;
  outcome_reason: string | null;
  created_at: string; // ISO 8601, UTC
  updated_at: string; // ISO 8601, UTC
}

const ISO = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ${col}`;

export async function findReport(tx: Tx, tenant: Pick<TenantContext, "orgId" | "userId">, runId?: string): Promise<ReportRow | undefined> {
  const rows = await tx.query<ReportRow>(
    `SELECT run_id, user_id, kind, year,
            to_char(COALESCE(from_month, make_date(year, 1, 1)), 'YYYY-MM') AS from_month,
            to_char(COALESCE(to_month, make_date(year, 12, 1)), 'YYYY-MM') AS to_month,
            stage, pages_read, orders_read, total_orders, report, approved_by, outcome_reason,
            ${ISO("created_at")}, ${ISO("updated_at")}
     FROM reports
     WHERE org_id = $1 AND ($2::uuid IS NOT NULL AND run_id = $2::uuid OR $2::uuid IS NULL AND user_id = $3)
     ORDER BY reports.created_at DESC LIMIT 1`,
    [tenant.orgId, runId ?? null, tenant.userId],
  );
  return rows[0];
}

// Progress in words, for get_report_status, tasks/get and the widget.
export function progressText(row: Pick<ReportRow, "stage" | "orders_read" | "total_orders" | "pages_read">): string {
  const total = row.total_orders;
  if (row.stage === "queued") return "Starting.";
  if (row.stage === "reading") {
    if (total === null) return `Reading orders: ${row.pages_read} page(s) so far.`;
    if (total === 0) return "Reading orders: there are none in this period.";
    return `Reading orders: ${row.orders_read} of ${total} (${progressPercent(row)}%).`;
  }
  if (row.stage === "computing") return "Computing the totals.";
  return "";
}
export function progressPercent(row: Pick<ReportRow, "stage" | "orders_read" | "total_orders">): number {
  if (isFinal(row.stage) || row.stage === "awaiting_approval") return 100;
  if (row.stage !== "reading" && row.stage !== "computing") return 0;
  if (row.stage === "computing" || !row.total_orders) return row.stage === "computing" ? 95 : 0;
  // Reading is most of the work: 0 to 90%.
  return Math.min(90, Math.round((row.orders_read / row.total_orders) * 90));
}

// ---- get_report_status's answer: small on purpose. The status, the stage,
// a plain error and next step, and (once saved) the report's headline figures.

export const WORKFLOW_STATUSES = ["queued", "running", "paused", "errored", "terminated", "complete", "waiting", "waitingForPause", "rollingBack", "unknown"] as const;

export const reportStatus = z.object({
  run_id: z.string(),
  kind: z.enum(REPORT_KINDS).describe("year_end (start_sales_report: approved, then published) or range (generate_sales_report: delivered to you)."),
  year: z.number().int().nullable(),
  from_month: z.string(),
  to_month: z.string(),
  stage: z
    .enum(STAGES)
    .describe(
      "Where the run is: queued, awaiting_confirmation, reading, computing, awaiting_approval, or the end: completed, published, refused, expired, failed or cancelled.",
    ),
  workflow_status: z.enum(WORKFLOW_STATUSES).describe("The Workflow instance's own status from Cloudflare (waiting = paused for an answer, using no CPU)."),
  pages_read: z.number().int().describe(`Pages of up to ${PAGE_SIZE} orders read so far.`),
  orders_read: z.number().int(),
  total_orders: z.number().int().nullable().describe("Orders in the period, counted when the run started; null before."),
  progress_percent: z.number().int().min(0).max(100),
  progress: z.string().describe("Progress in words, e.g. 'Reading orders: 300 of 450 (60%)'."),
  started_by_you: z.boolean(),
  finished: z.boolean(),
  error: z.string().nullable().describe("Why the run failed, was refused, expired or was cancelled; null otherwise."),
  next_step: z.string().describe("What to do now."),
  report: reportSchema.nullable().describe("The report, once it is saved; null before."),
});
export type ReportStatus = z.infer<typeof reportStatus>;

const NEXT: Record<Stage, string> = {
  queued: "The run is starting. Wait a few seconds and call get_report_status again.",
  awaiting_confirmation:
    "This report covers more than a year, so it waits for the person who asked to confirm it. In a client with Tasks, answer the task's form; otherwise call confirm_sales_report with this run_id and confirm true or false.",
  reading: "The orders are being read page by page. Wait a few seconds and call get_report_status again.",
  computing: "The totals are being computed. Wait a few seconds and call get_report_status again.",
  awaiting_approval: "The report is ready and waits for a company admin's approval. An admin can call approve_report with this run_id (within 7 days).",
  completed: "The report is ready (shown here). Nothing else to do.",
  published: "The report is published. Nothing else to do.",
  refused: "The report was not published. Start a new report with start_sales_report if it is still needed.",
  expired: "Nobody approved the report within 7 days, so it was not published. Start a new report with start_sales_report.",
  failed: "The run stopped after its retries. Start a new report; the old run changed nothing.",
  cancelled: "The run was cancelled and changed nothing. Start a new report if it is still needed.",
};

// Combines the run's row (ours, in Neon) with the instance's status (Cloudflare's).
// If Cloudflare says the instance errored or was terminated but no step could
// record it, the run is reported as failed or cancelled, rather than "still reading".
export function toStatus(row: ReportRow, workflow: { status: string; error?: { message: string } }, callerId: string): ReportStatus {
  const workflowStatus = (WORKFLOW_STATUSES as readonly string[]).includes(workflow.status) ? (workflow.status as ReportStatus["workflow_status"]) : "unknown";
  const stopped = (workflowStatus === "errored" || workflowStatus === "terminated") && !isFinal(row.stage);
  const stage: Stage = stopped ? (workflowStatus === "terminated" ? "cancelled" : "failed") : row.stage;
  const error = stopped
    ? `The run stopped at the "${row.stage}" stage: ${workflow.error?.message ?? "it was stopped"}.`
    : ["refused", "expired", "failed", "cancelled"].includes(stage)
      ? row.outcome_reason
      : null;
  return {
    run_id: row.run_id,
    kind: row.kind,
    year: row.year,
    from_month: row.from_month,
    to_month: row.to_month,
    stage,
    workflow_status: workflowStatus,
    pages_read: row.pages_read,
    orders_read: row.orders_read,
    total_orders: row.total_orders,
    progress_percent: progressPercent({ ...row, stage }),
    progress: progressText({ ...row, stage }),
    started_by_you: row.user_id === callerId,
    finished: isFinal(stage),
    error,
    next_step: NEXT[stage],
    report: row.report,
  };
}

const periodName = (s: Pick<ReportStatus, "year" | "from_month" | "to_month">) => (s.year !== null ? String(s.year) : `${s.from_month} to ${s.to_month}`);

// The report's headline figures in a few lines (also the task's result text).
export function reportText(r: Report): string[] {
  const lines: string[] = [];
  const best = r.months.reduce((a, b) => (b.revenue > a.revenue ? b : a), r.months[0]);
  lines.push(
    `${r.orders} orders, revenue ${r.revenue.toFixed(2)}, average order ${r.average_order_value.toFixed(2)}.` +
      (r.orders && best ? ` Best month ${best.month} (${best.revenue.toFixed(2)}).` : ""),
  );
  if (r.top_products.length) lines.push(`Top products: ${r.top_products.slice(0, 3).map((p) => `${p.product} (${p.revenue.toFixed(2)})`).join(", ")}.`);
  if (r.top_customers.length) lines.push(`Top customers: ${r.top_customers.slice(0, 3).map((c) => `${c.customer} (${c.revenue.toFixed(2)})`).join(", ")}.`);
  return lines;
}

export function statusText(s: ReportStatus): string {
  const lines = [`Report ${s.run_id} for ${periodName(s)}: ${s.stage.replaceAll("_", " ")}.${s.progress ? ` ${s.progress}` : ""}`];
  if (s.error) lines.push(`Reason: ${s.error}`);
  if (s.report) lines.push(...reportText(s.report));
  lines.push(s.next_step);
  return lines.join("\n");
}
