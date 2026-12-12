// The screen for generate_sales_report: the library's report component.
import { createRoot } from "react-dom/client";
import { ReportPanel, type ReportStatus } from "./components/report-panel";
import { Status, useWidget } from "./widget";

function TaskStatus() {
  const state = useWidget<ReportStatus>("Stockroom report progress");
  if (!state.data?.run_id || !state.data.stage) return <Status state={state} />;
  return (
    <main>
      <ReportPanel title="Sales report" status={state.data} app={state.app} />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
