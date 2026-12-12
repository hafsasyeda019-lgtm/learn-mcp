// Step 13: year-end sales reports on a Cloudflare Workflow.
//
// Three kinds of test:
// 1. The report's maths on its own (no Neon, no Workflow).
// 2. Real runs of the SalesReportWorkflow in the local Workers runtime,
//    driven through /mcp with the three tools, against the dev (main) Neon
//    branch. The test controls each run with the plugin's Workflow
//    introspector (introspectWorkflow): it skips the 2-second pauses, makes a
//    step fail on purpose, or makes the approval wait time out.
//    - a full run: start, built page by page, waits, approved, published;
//    - a failed step is retried and the run still gives the right report;
//    - a step that keeps failing ends the run as failed, with a reason;
//    - no approval in time: expired;
//    - authority at run time: the approver is demoted between approving and
//      publishing, so the report is refused, not published.
// 3. Who may see and approve what: only the caller's company, admins only.
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { buildReport, emptyTotals, foldPage, mergeTotals, monthCount, monthsOf, PAGE_SIZE, periodDates, setStage, yearPeriod, yearOf, type Line } from "../src/reports";
import { APPROVER_NOT_ADMIN, STARTER_REMOVED } from "../src/report-workflow";
import { forTenant } from "../src/db";
import { addMember, authDb, callToolAs, connectUser, makeEnterprise, seedCompany, sharedTenant, sqlAs, type Connected } from "./helpers";

const YEAR = 2026; // the demo sales are all in 2026

// The pauses between pages, by name. (Named on purpose: in this version of
// the test plugin, disableSleeps() with no list stops the run after its
// first pause instead of skipping them.)
const PAUSES = Array.from({ length: 10 }, (_, i) => ({ name: `pause-after-page-${i + 1}` }));

// ---- 1. The maths.

describe("the report's maths", () => {
  const line = (order_id: number, month: string, product: string, customer: string, units: number, cents: number): Line => ({ order_id, month, product, customer, units, cents });

  it("counts an order once per month and customer, however many lines it has", () => {
    const t = foldPage([
      line(1, "2026-03", "Stapler", "Saddar", 2, 1000),
      line(1, "2026-03", "Pen", "Saddar", 10, 500),
      line(2, "2026-03", "Pen", "Al-Noor", 1, 50),
    ]);
    expect(t.orders).toBe(2);
    expect(t.cents).toBe(1550);
    expect(t.months["2026-03"]).toEqual({ orders: 2, units: 13, cents: 1550 });
    expect(t.customers.Saddar).toEqual({ orders: 1, units: 12, cents: 1500 });
    expect(t.products.Pen).toEqual({ orders: 2, units: 11, cents: 550 });
  });

  it("adds pages together and builds all twelve months, ranked tops and the average", () => {
    const merged = mergeTotals([foldPage([line(1, "2026-01", "A", "X", 1, 999)]), foldPage([line(2, "2026-12", "B", "Y", 3, 3001)]), emptyTotals()]);
    const r = buildReport(yearPeriod(YEAR), merged);
    expect(r.orders).toBe(2);
    expect(r.revenue).toBe(40);
    expect(r.average_order_value).toBe(20);
    expect(r.months).toHaveLength(12);
    expect(r.months[0]).toEqual({ month: "2026-01", orders: 1, revenue: 9.99 });
    expect(r.months[11]).toEqual({ month: "2026-12", orders: 1, revenue: 30.01 });
    expect(r.top_products.map((p) => p.product)).toEqual(["B", "A"]);
    expect(r).toMatchObject({ year: YEAR, from_month: "2026-01", to_month: "2026-12" });
    expect(buildReport(yearPeriod(YEAR), emptyTotals()).average_order_value).toBe(0);
  });

  // Step 14: reports over any run of months.
  it("handles a period that crosses a year end", () => {
    const p = { from: "2025-11", to: "2026-02" };
    expect(monthCount(p)).toBe(4);
    expect(monthsOf(p)).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
    // The SQL reads up to (not including) the first day after the last month.
    expect(periodDates(p)).toEqual({ fromDate: "2025-11-01", toDateExclusive: "2026-03-01" });
    expect(periodDates({ from: "2026-12", to: "2026-12" }).toDateExclusive).toBe("2027-01-01");
    expect(yearOf(p)).toBeNull();
    expect(yearOf(yearPeriod(2026))).toBe(2026);
    expect(monthCount({ from: "2025-01", to: "2026-06" })).toBe(18);
    const r = buildReport(p, foldPage([line(1, "2025-12", "A", "X", 1, 500)]));
    expect(r.months.map((m) => m.month)).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
    expect(r.months[1].revenue).toBe(5);
    expect(r.year).toBeNull();
  });
});

// ---- 2 and 3: against the dev (main) Neon branch.

let admin: Connected; // company A (shared tier): its owner, so an admin
let other: Connected; // company B (enterprise tier): a different company

beforeAll(async () => {
  admin = await connectUser({ name: "Reporter A" });
  other = await connectUser({ name: "Reporter B" });
  await seedCompany(admin.orgId);
  await makeEnterprise(other.orgId);
  await seedCompany(other.orgId, true);
});

// The year's figures straight from the sales tables, to check the report.
async function expectedFigures(orgId: string, enterprise = false) {
  const [row] = await sqlAs<{ orders: number; revenue: number }>(
    "owner",
    `SELECT count(DISTINCT o.order_id)::int AS orders, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
     FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE o.org_id = $1 AND o.order_date >= make_date($2, 1, 1) AND o.order_date < make_date($2 + 1, 1, 1)`,
    [orgId, YEAR],
    undefined,
    enterprise,
  );
  return row;
}

const runRowOf = async (orgId: string, runId: string, enterprise = false) =>
  (await sqlAs<{ stage: string; user_id: string; approved_by: string | null; outcome_reason: string | null; pages_read: number }>(
    "owner",
    `SELECT stage, user_id, approved_by, outcome_reason, pages_read FROM reports WHERE org_id = $1 AND run_id = $2`,
    [orgId, runId],
    undefined,
    enterprise,
  ))[0];

// Starts a report through the tool and returns its run id and the instance's
// introspector (the test must have called introspectWorkflow first).
async function start(c: Connected, wf: Awaited<ReturnType<typeof introspectWorkflow>>) {
  const reply = await callToolAs(c.token, "start_sales_report", { year: YEAR });
  expect(reply.isError).toBeFalsy();
  const runId: string = reply.structuredContent.run_id;
  const [instance] = await wf.get();
  return { runId, instance };
}

// A member of company A who is not an admin, connected to company A.
async function memberOfA(role: "admin" | "member"): Promise<Connected> {
  const u = await connectUser({ name: `Extra ${role}` });
  await addMember(admin.orgId, u.userId, role);
  const email = (await authDb().prepare(`SELECT email FROM user WHERE id = ?`).bind(u.userId).first<{ email: string }>())!.email;
  return connectUser({ existingEmail: email, companyName: "Reporter A's company" });
}

let publishedRun: string; // a finished run of company A, for the isolation tests

describe("a full run, through the three tools", () => {
  it("returns a run id at once, builds the report page by page, waits for approval, then publishes", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps(PAUSES); // skip the 2-second pauses between pages
    });
    const { runId, instance } = await start(admin, wf);
    publishedRun = runId;

    // The report is saved, then the run waits (no CPU) for the approval event.
    // (Deployed, the instance status is now "waiting"; the local test runtime
    // keeps reporting "running" while it waits, so the test checks the step.)
    await instance.waitForStepResult({ name: "save-report" });
    const status = await callToolAs(admin.token, "get_report_status", { run_id: runId });
    expect(status.isError).toBeFalsy();
    const s = status.structuredContent;
    expect(s).toMatchObject({ stage: "awaiting_approval", finished: false, started_by_you: true, error: null });
    const expected = await expectedFigures(admin.orgId);
    expect(s.report.orders).toBe(expected.orders);
    expect(s.report.revenue).toBeCloseTo(expected.revenue, 2);
    expect(s.report.months).toHaveLength(12);
    // Pages of 100 orders, plus the empty page that ends the loop.
    expect(s.pages_read).toBe(Math.ceil(expected.orders / PAGE_SIZE) + 1);
    expect(status.content[0].text).toContain("awaiting approval");

    const approved = await callToolAs(admin.token, "approve_report", { run_id: runId });
    expect(approved.isError).toBeFalsy();
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ outcome: "published" });

    const done = (await callToolAs(admin.token, "get_report_status", {})).structuredContent; // no run_id: the latest
    expect(done).toMatchObject({ run_id: runId, stage: "published", finished: true });
    expect(await runRowOf(admin.orgId, runId)).toMatchObject({ stage: "published", approved_by: admin.userId });

    // Approving again changes nothing.
    const again = await callToolAs(admin.token, "approve_report", { run_id: runId });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain("already published");
  });
});

describe("retries and failures", () => {
  it("a step that fails twice is retried, and the report is still right", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps(PAUSES);
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read-page-1" }, new Error("Neon timeout"), 2); // fails twice, then works
    });
    const { runId, instance } = await start(admin, wf);
    await instance.waitForStepResult({ name: "save-report" });
    const s = (await callToolAs(admin.token, "get_report_status", { run_id: runId })).structuredContent;
    expect(s.stage).toBe("awaiting_approval");
    expect(s.report.orders).toBe((await expectedFigures(admin.orgId)).orders);
  });

  it("a step that keeps failing ends the run as failed, with a reason and what to do next", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps(PAUSES);
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read-page-2" }, new Error("Neon timeout")); // every try
    });
    const { runId, instance } = await start(admin, wf);
    await instance.waitForStatus("errored");
    const s = (await callToolAs(admin.token, "get_report_status", { run_id: runId })).structuredContent;
    expect(s).toMatchObject({ stage: "failed", workflow_status: "errored", finished: true, report: null });
    expect(s.error).toContain("Neon timeout");
    expect(s.next_step).toContain("Start a new report");
  });

  it("with no approval in time, the run expires and nothing is published", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps(PAUSES);
      await m.forceEventTimeout({ name: "wait-for-approval" });
    });
    const { runId, instance } = await start(admin, wf);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ outcome: "expired" });
    expect(await runRowOf(admin.orgId, runId)).toMatchObject({ stage: "expired", approved_by: null });
  });

  it("a finished run's stage never changes again (a late retry can't undo an ending)", async () => {
    const tenant = sharedTenant(admin);
    expect(await forTenant(env, tenant, (tx) => setStage(tx, admin.orgId, publishedRun, "reading"))).toBeUndefined();
    expect((await runRowOf(admin.orgId, publishedRun)).stage).toBe("published");
  });
});

describe("authority at run time", () => {
  it("an admin approves, is demoted before the publish step runs, and the report is refused", async () => {
    const approver = await memberOfA("admin");
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps(PAUSES);
      // The first try of "publish" fails, so the real publish runs 5 seconds
      // later (the retry delay): time for the demotion to land in between.
      await m.mockStepError({ name: "publish" }, new Error("Neon asleep"), 1);
    });
    const { runId, instance } = await start(admin, wf);
    await instance.waitForStepResult({ name: "save-report" });

    const approved = await callToolAs(approver.token, "approve_report", { run_id: runId });
    expect(approved.isError).toBeFalsy(); // they were an admin when they approved
    await authDb().prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`).bind(admin.orgId, approver.userId).run();

    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ outcome: "refused", reason: APPROVER_NOT_ADMIN });
    expect(await runRowOf(admin.orgId, runId)).toMatchObject({ stage: "refused", approved_by: null, outcome_reason: APPROVER_NOT_ADMIN });
    const s = (await callToolAs(admin.token, "get_report_status", { run_id: runId })).structuredContent;
    expect(s).toMatchObject({ stage: "refused", error: APPROVER_NOT_ADMIN });
  });

  // Step 16: the removal twin of the demotion test above.
  it("the person who started the report is removed before the publish step runs, and the report is refused", async () => {
    const starter = await memberOfA("admin");
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps(PAUSES);
      await m.mockStepError({ name: "publish" }, new Error("Neon asleep"), 1);
    });
    const { runId, instance } = await start(starter, wf);
    await instance.waitForStepResult({ name: "save-report" });

    expect((await callToolAs(admin.token, "approve_report", { run_id: runId })).isError).toBeFalsy();
    await authDb().prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(admin.orgId, starter.userId).run();

    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ outcome: "refused", reason: STARTER_REMOVED });
    expect(await runRowOf(admin.orgId, runId)).toMatchObject({ stage: "refused", approved_by: null });
  });

  it("a plain member can check a report but not approve it", async () => {
    const member = await memberOfA("member");
    const status = await callToolAs(member.token, "get_report_status", { run_id: publishedRun });
    expect(status.structuredContent).toMatchObject({ stage: "published", started_by_you: false });
    const reply = await callToolAs(member.token, "approve_report", { run_id: publishedRun });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("403");
  });
});

describe("tenant isolation", () => {
  it("an enterprise company's run is built in its own database", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps(PAUSES);
    });
    const { runId, instance } = await start(other, wf);
    await instance.waitForStepResult({ name: "save-report" });
    expect(await runRowOf(other.orgId, runId, true)).toMatchObject({ stage: "awaiting_approval", user_id: other.userId });
    expect(await runRowOf(other.orgId, runId, false)).toBeUndefined(); // nothing in the shared database
    const s = (await callToolAs(other.token, "get_report_status", { run_id: runId })).structuredContent;
    expect(s.report.orders).toBe((await expectedFigures(other.orgId, true)).orders);
  });

  it("another company can neither see nor approve company A's run, even with its right run id", async () => {
    const seen = await callToolAs(other.token, "get_report_status", { run_id: publishedRun });
    expect(seen.isError).toBe(true);
    expect(seen.content[0].text).toContain("No report with that run_id");
    const approved = await callToolAs(other.token, "approve_report", { run_id: publishedRun });
    expect(approved.isError).toBe(true);
    expect(approved.content[0].text).toContain("No report with that run_id");
    // B's "latest report" is its own, never A's.
    const latest = (await callToolAs(other.token, "get_report_status", {})).structuredContent;
    expect(latest.run_id).not.toBe(publishedRun);
  });

  it("row-level security hides company A's runs from company B, even in raw SQL as the app", async () => {
    const rows = await sqlAs("app", `SELECT run_id FROM reports WHERE run_id = $1`, [publishedRun], other.orgId);
    expect(rows).toEqual([]);
  });
});
