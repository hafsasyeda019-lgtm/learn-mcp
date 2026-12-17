// The KPI dashboard screen (show_inventory_dashboard): the headline numbers,
// what needs reordering, the open orders and stock value by supplier. Every
// number comes from the server, scoped to the caller's company; this page
// only lays them out.
import { createRoot } from "react-dom/client";
import { BarChart } from "./components/bar-chart";
import { Badge, DataTable, type Row } from "./components/data-table";
import { KpiCards } from "./components/kpi-cards";
import { Status, useWidget } from "./widget";

interface DashboardData {
  currency: string;
  kpis: {
    stock_value: number | null; // null for staff
    products: number;
    low: number;
    out: number;
    open_orders: number;
    open_order_value: number | null;
    waiting_for_approval: number;
    late_deliveries: number;
  };
  needs_reorder: Row[];
  open_orders: Row[];
  value_by_supplier: { supplier: string; value: number }[];
}

function Dashboard() {
  const state = useWidget<DashboardData>("Stockroom inventory dashboard");
  const { data } = state;
  if (!data) return <Status state={state} />;
  const k = data.kpis;
  // Staff get no prices (the server sends null): show counts only.
  const prices = k.stock_value !== null;
  return (
    <main>
      <h1>Stockroom overview</h1>
      <p className="note">{prices ? `Amounts in ${data.currency}, at unit cost.` : "Prices and stock value are shown to managers only."}</p>
      <div className="panels">
        <div className="cell wide">
          <KpiCards
            title="Key numbers"
            cards={[
              ...(k.stock_value === null ? [] : [{ label: "Stock value", value: k.stock_value, format: "money" as const, previous: null }]),
              { label: "Low stock", value: k.low, format: "count", previous: null },
              { label: "Out of stock", value: k.out, format: "count", previous: null },
              { label: "Open orders", value: k.open_orders, format: "count", previous: null },
              { label: "Waiting for approval", value: k.waiting_for_approval, format: "count", previous: null },
              { label: "Late deliveries", value: k.late_deliveries, format: "count", previous: null },
            ]}
          />
        </div>
        <div className="cell wide">
          <DataTable
            title="Needs reordering"
            empty="Nothing is at or below its reorder level."
            columns={[
              { key: "sku", label: "SKU", format: "text" },
              { key: "name", label: "Product", format: "text" },
              { key: "on_hand", label: "On hand", format: "count" },
              { key: "reorder_level", label: "Reorder at", format: "count" },
              { key: "status", label: "Status", format: "text", render: (r) => <Badge value={String(r.status)} /> },
            ]}
            rows={data.needs_reorder}
          />
        </div>
        <div className="cell wide">
          <DataTable
            title="Open purchase orders"
            empty="No open purchase orders."
            columns={[
              { key: "po_ref", label: "Order", format: "text" },
              { key: "supplier", label: "Supplier", format: "text" },
              { key: "status", label: "Status", format: "text", render: (r) => <Badge value={r.late ? "late" : String(r.status)} /> },
              { key: "expected_by", label: "Due", format: "text" },
              ...(prices ? [{ key: "total", label: "Total", format: "money" as const }] : []),
            ]}
            rows={data.open_orders}
          />
        </div>
        {prices && (
          <div className="cell wide">
            <BarChart title="Stock value by supplier" bars={data.value_by_supplier.map((s) => ({ label: s.supplier, value: s.value, estimate: false }))} />
          </div>
        )}
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Dashboard />);
