// TaskStatus: the screen for generate_sales_report and get_report_status.
//
// While the report runs, it shows a progress bar and the stage in words, and
// checks again every few seconds by calling get_report_status through the
// host (app.callServerTool). Each check goes to /mcp with the user's own
// token, so the server re-checks the company every time: this screen can
// never see another company's report. When the report is ready it shows the
// totals, a bar per month and the top products and customers.
//
// A long report that waits for a confirmation shows Yes and No buttons
// (confirm_sales_report), and a running one a Cancel button
// (cancel_sales_report): the same actions as tasks/update and tasks/cancel,
// for hosts without Tasks.
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { money, Status, textOf, useWidget, type ToolResult } from "./widget";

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
interface ReportStatus {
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

function TaskStatus() {
  const state = useWidget<ReportStatus>("Stockroom report progress");
  const [status, setStatus] = useState<ReportStatus | null>(null);
  const [polls, setPolls] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // The tool's own result is the first status.
  useEffect(() => {
    if (state.data?.run_id) setStatus(state.data);
  }, [state.data]);

  async function call(name: string, args: Record<string, unknown>): Promise<ToolResult | null> {
    if (!state.app) return null;
    try {
      const result = (await state.app.callServerTool({ name, arguments: args })) as ToolResult;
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
  const waitingForPerson = status?.stage === "awaiting_confirmation" || status?.stage === "awaiting_approval";
  useEffect(() => {
    if (!status || status.finished || waitingForPerson || polls >= MAX_POLLS) return;
    const timer = setTimeout(() => {
      setPolls((n) => n + 1);
      void refresh(status.run_id);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [status, polls, waitingForPerson]);

  async function act(name: string, args: Record<string, unknown>) {
    if (!status) return;
    setBusy(true);
    await call(name, { run_id: status.run_id, ...args });
    setPolls(0);
    await refresh(status.run_id);
    setBusy(false);
  }

  if (!status) return <Status state={state} />;
  const period = status.from_month === status.to_month ? status.from_month : `${status.from_month} to ${status.to_month}`;

  return (
    <main>
      <h1>Sales report, {period}</h1>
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
      <style>{`
        .track { background: var(--bg-soft); border-radius: 6px; height: 12px; overflow: hidden; margin: 8px 0 4px; }
        .fill { display: block; height: 100%; background: var(--accent); transition: width 0.4s; }
        .bars { list-style: none; margin: 0 0 10px; padding: 0; }
        .bars li { display: grid; grid-template-columns: 70px 1fr auto; gap: 8px; align-items: center; margin: 3px 0; }
        .bar-track { background: var(--bg-soft); border-radius: 4px; height: 12px; }
        .bar { display: block; height: 100%; border-radius: 4px; background: var(--accent); min-width: 2px; }
        .bar-value { font-variant-numeric: tabular-nums; }
        .tops { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
        .tops ol { margin: 4px 0; padding-left: 20px; }
      `}</style>
    </main>
  );
}

function ReportView({ report }: { report: Report }) {
  const max = Math.max(1, ...report.months.map((m) => m.revenue));
  return (
    <>
      <div className="totals">
        <span>
          Orders <strong>{report.orders}</strong>
        </span>
        <span>
          Revenue <strong>{money(report.revenue)}</strong>
        </span>
        <span>
          Average order <strong>{money(report.average_order_value)}</strong>
        </span>
      </div>
      <ul className="bars" aria-label="Revenue by month">
        {report.months.map((m) => (
          <li key={m.month}>
            <span>{m.month}</span>
            <span className="bar-track">
              <span className="bar" style={{ width: `${(m.revenue / max) * 100}%` }} />
            </span>
            <span className="bar-value">{money(m.revenue)}</span>
          </li>
        ))}
      </ul>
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

createRoot(document.getElementById("root")!).render(<TaskStatus />);
