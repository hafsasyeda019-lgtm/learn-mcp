// Report: a sales report run, from progress bar to finished report.
//
// While the report runs, it shows the stage in words and checks again every
// few seconds by calling get_report_status through the host. Each check goes
// to /mcp with the user's own token, so the server re-checks the company
// every time. A long report that waits for a confirmation shows Yes and No
// (confirm_sales_report), a running one a Cancel button
// (cancel_sales_report): what tasks/update and tasks/cancel do, for hosts
// without Tasks. The finished report reuses the KPI cards and the bar chart.
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { money, textOf, type ToolResult } from "../widget";
import { BarChart } from "./bar-chart";
import { KpiCards } from "./kpi-cards";
import { Panel, type PanelProps } from "./panel";

interface Report {
  year: number | null;
  from_month: string;
  to_month: string;
  orders: number;
  revenue: number;
  average_order_value: number;
  months: { month: string; orders: number; revenue: number }[];
  top_products: { product: string; units: number; revenue: number }[];
  top_customers: { customer: string; orders: number; revenue: number }[];
}
export interface ReportStatus {
  run_id: string;
  kind: "year_end" | "range";
  from_month: string;
  to_month: string;
  stage: string;
  progress_percent: number;
  progress: string;
  started_by_you: boolean;
  finished: boolean;
  error: string | null;
  next_step: string;
  report: Report | null;
}

// How long to wait between checks. A page of orders takes about 2 seconds.
const POLL_MS = 3000;
// Stop checking after this many tries (about 10 minutes); a Refresh button
// lets the user carry on.
const MAX_POLLS = 200;

export function ReportPanel({ title, note, status: first, app }: PanelProps & { status: ReportStatus; app: App | null }) {
  const [status, setStatus] = useState(first);
  const [polls, setPolls] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // The tool's own result is the first status.
  useEffect(() => setStatus(first), [first]);

  async function call(name: string, args: Record<string, unknown>): Promise<ToolResult | null> {
    if (!app) return null;
    try {
      const result = (await app.callServerTool({ name, arguments: args })) as ToolResult;
      if (result.isError) setActionError(textOf(result));
      return result;
    } catch (err) {
      setActionError(`Couldn't reach the server: ${(err as Error).message}`);
      return null;
    }
  }

  async function refresh(runId: string) {
    const result = await call("get_report_status", { run_id: runId });
    if (result && !result.isError && result.structuredContent) {
      setActionError(null);
      setStatus(result.structuredContent as unknown as ReportStatus);
    }
  }

  // Check again every few seconds until the report has finished. A report
  // waiting for a confirmation or an approval waits for a person, so the
  // screen stops checking until someone acts.
  const waitingForPerson = status.stage === "awaiting_confirmation" || status.stage === "awaiting_approval";
  useEffect(() => {
    if (status.finished || waitingForPerson || polls >= MAX_POLLS) return;
    const timer = setTimeout(() => {
      setPolls((n) => n + 1);
      void refresh(status.run_id);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [status, polls, waitingForPerson]);

  async function act(name: string, args: Record<string, unknown>) {
    setBusy(true);
    await call(name, { run_id: status.run_id, ...args });
    setPolls(0);
    await refresh(status.run_id);
    setBusy(false);
  }

  const period = status.from_month === status.to_month ? status.from_month : `${status.from_month} to ${status.to_month}`;

  return (
    <Panel title={`${title}, ${period}`} note={note}>
      {!status.finished && (
        <>
          <div className="track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={status.progress_percent}>
            <span className="fill" style={{ width: `${status.progress_percent}%` }} />
          </div>
          <p className="note">{status.progress || status.stage.replaceAll("_", " ")}</p>
        </>
      )}
      {status.stage === "awaiting_confirmation" && (
        <div className="row">
          <span>This report covers more than a year. Run it?</span>
          {status.started_by_you ? (
            <>
              <button className="primary" disabled={busy} onClick={() => act("confirm_sales_report", { confirm: true })}>
                Yes, run it
              </button>
              <button disabled={busy} onClick={() => act("confirm_sales_report", { confirm: false })}>
                No
              </button>
            </>
          ) : (
            <span className="note">Only the person who asked for it can answer.</span>
          )}
        </div>
      )}
      {!status.finished && (
        <div className="row">
          <button disabled={busy} onClick={() => act("cancel_sales_report", {})}>
            Cancel report
          </button>
          {polls >= MAX_POLLS && (
            <button disabled={busy} onClick={() => setPolls(0)}>
              Keep checking
            </button>
          )}
        </div>
      )}
      {status.error && <p className="note error">{status.error}</p>}
      {actionError && <p className="note error">{actionError}</p>}
      {status.report && <ReportView report={status.report} />}
      {status.finished && !status.report && <p className="note">{status.next_step}</p>}
    </Panel>
  );
}

function ReportView({ report }: { report: Report }) {
  return (
    <>
      <KpiCards
        title="Key numbers"
        cards={[
          { label: "Revenue", value: report.revenue, format: "money", previous: null },
          { label: "Orders", value: report.orders, format: "count", previous: null },
          { label: "Average order", value: report.average_order_value, format: "money", previous: null },
        ]}
      />
      <BarChart title="Revenue by month" bars={report.months.map((m) => ({ label: m.month, value: m.revenue, estimate: false }))} />
      <div className="tops">
        <div>
          <strong>Top products</strong>
          <ol>
            {report.top_products.slice(0, 5).map((p) => (
              <li key={p.product}>
                {p.product}: {money(p.revenue)}
              </li>
            ))}
          </ol>
        </div>
        <div>
          <strong>Top customers</strong>
          <ol>
            {report.top_customers.slice(0, 5).map((c) => (
              <li key={c.customer}>
                {c.customer}: {money(c.revenue)}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </>
  );
}
