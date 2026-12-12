// Step 19: the screen for show_dashboard. The model picked the panels, the
// server filled them; this page only lays them out, in the model's order,
// with the same components the single-view screens use.
//
// `component` decides what is drawn. Anything this page doesn't know is
// skipped with a short note, never guessed at and never rendered as HTML.
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { createRoot } from "react-dom/client";
import { BarChart, type Bar } from "./components/bar-chart";
import { DataTable, type Column, type More, type Row } from "./components/data-table";
import { KpiCards, type Kpi } from "./components/kpi-cards";
import { OrderForm, type FormOptions, type Prefill } from "./components/order-form";
import { Panel } from "./components/panel";
import { ReportPanel, type ReportStatus } from "./components/report-panel";
import { Status, useWidget } from "./widget";

type DashboardPanel = { title: string; note: string | null } & (
  | { component: "kpi"; cards: Kpi[] }
  | { component: "chart"; bars: Bar[]; target: number | null }
  | { component: "table"; columns: Column[]; rows: Row[]; more: More | null }
  | { component: "form"; options: FormOptions; prefill: Prefill }
  | { component: "report"; status: ReportStatus }
  | { component: "message"; text: string }
);
interface DashboardData {
  title: string;
  from: string | null;
  to: string | null;
  currency: string;
  panels: DashboardPanel[];
}

function draw(p: DashboardPanel, app: App | null) {
  switch (p.component) {
    case "kpi":
      return <KpiCards {...p} />;
    case "chart":
      return <BarChart {...p} />;
    case "table":
      return <DataTable {...p} app={app} />;
    case "form":
      return <OrderForm {...p} app={app} />;
    case "report":
      return <ReportPanel {...p} app={app} />;
    case "message":
      return <Panel title={p.title} note={p.text}>{null}</Panel>;
    default:
      return <p className="note">This panel can't be shown here.</p>;
  }
}

function Dashboard() {
  const state = useWidget<DashboardData>("Stockroom dashboard");
  const { data } = state;
  if (!data) return <Status state={state} />;
  const period = data.from || data.to ? `${data.from ?? "Start"} to ${data.to ?? "today"}` : "All time";
  return (
    <main>
      <h1>{data.title}</h1>
      <p className="note">
        {period}. Amounts in {data.currency}.
      </p>
      <div className="panels">
        {data.panels.map((p, i) => (
          // Charts may sit side by side on a wide screen; the rest need the full width.
          <div key={i} className={p.component === "chart" ? "cell" : "cell wide"}>
            {draw(p, state.app)}
          </div>
        ))}
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Dashboard />);
