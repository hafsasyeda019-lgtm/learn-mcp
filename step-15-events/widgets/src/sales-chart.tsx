// SalesChart: the screen for get_sales_summary.
//
// A simple horizontal bar chart of revenue per month, product or customer,
// drawn with plain HTML and CSS: no chart library, so the page stays small.
// get_sales_summary already returns small totals (at most 24 groups), never
// individual orders, so the payload stays small too.
import { createRoot } from "react-dom/client";
import { money, Status, useWidget } from "./widget";

type Row = Record<string, string | number | null>;
interface Summary {
  group_by: "month" | "product" | "customer";
  totals: { orders?: number; revenue?: number; average_order_value?: number };
  rows: Row[];
}

const TITLES = { month: "Revenue by month", product: "Revenue by product", customer: "Revenue by customer" };

function SalesChart() {
  const state = useWidget<Summary>("Stockroom sales chart");
  const summary = state.data;
  if (!summary) return <Status state={state} />;

  // The label is the grouping column (month, product or customer).
  const label = (r: Row) => String(r[summary.group_by] ?? "(none)");
  const revenue = (r: Row) => Number(r.revenue ?? 0);
  const max = Math.max(1, ...summary.rows.map(revenue));
  const t = summary.totals;
  const period = [state.input?.from, state.input?.to].some(Boolean)
    ? ` (${state.input?.from ?? "start"} to ${state.input?.to ?? "today"})`
    : " (all time)";

  return (
    <main>
      <h1>
        {TITLES[summary.group_by]}
        {period}
      </h1>
      <div className="totals">
        <span>
          Orders <strong>{t.orders ?? 0}</strong>
        </span>
        <span>
          Revenue <strong>{money(t.revenue ?? 0)}</strong>
        </span>
        <span>
          Average order <strong>{money(t.average_order_value ?? 0)}</strong>
        </span>
      </div>
      {summary.rows.length === 0 ? (
        <p className="note">No sales in this period.</p>
      ) : (
        // A list of labelled bars; screen readers read each label and amount.
        <ul className="bars" aria-label={TITLES[summary.group_by]}>
          {summary.rows.map((r) => (
            <li key={label(r)}>
              <span className="bar-label" title={label(r)}>
                {label(r)}
              </span>
              <span className="bar-track">
                <span className="bar" style={{ width: `${(revenue(r) / max) * 100}%` }} />
              </span>
              <span className="bar-value">{money(revenue(r))}</span>
            </li>
          ))}
        </ul>
      )}
      <style>{`
        .bars { list-style: none; margin: 0; padding: 0; }
        .bars li { display: grid; grid-template-columns: minmax(80px, 30%) 1fr auto; gap: 8px; align-items: center; margin: 4px 0; }
        .bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .bar-track { background: var(--bg-soft); border-radius: 4px; height: 16px; }
        .bar { display: block; height: 100%; border-radius: 4px; background: var(--accent); min-width: 2px; }
        .bar-value { font-variant-numeric: tabular-nums; }
      `}</style>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
