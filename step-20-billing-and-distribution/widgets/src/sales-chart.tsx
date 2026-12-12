// The screen for get_sales_summary: the library's KPI cards and bar chart.
import { createRoot } from "react-dom/client";
import { BarChart } from "./components/bar-chart";
import { KpiCards } from "./components/kpi-cards";
import { Status, useWidget } from "./widget";

interface Summary {
  group_by: "month" | "product" | "customer" | "category" | "city";
  totals: { orders?: number; revenue?: number; average_order_value?: number };
  rows: Record<string, string | number | null>[];
}

function SalesChart() {
  const state = useWidget<Summary>("Stockroom sales chart");
  const { data, input } = state;
  if (!data) return <Status state={state} />;
  const period = input?.from || input?.to ? `${input.from ?? "start"} to ${input.to ?? "today"}` : "all time";
  const { orders, revenue, average_order_value } = data.totals;
  return (
    <main>
      <KpiCards
        title={`Sales, ${period}`}
        cards={[
          { label: "Revenue", value: revenue ?? 0, format: "money", previous: null },
          { label: "Orders", value: orders ?? 0, format: "count", previous: null },
          { label: "Average order", value: average_order_value ?? 0, format: "money", previous: null },
        ]}
      />
      {data.rows.length === 0 ? (
        <p className="note">No sales in this period.</p>
      ) : (
        <BarChart
          title={`Revenue by ${data.group_by}`}
          // The label is the grouping column (month, product, customer...).
          bars={data.rows.map((r) => ({ label: String(r[data.group_by] ?? "(none)"), value: Number(r.revenue ?? 0), estimate: false }))}
        />
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
