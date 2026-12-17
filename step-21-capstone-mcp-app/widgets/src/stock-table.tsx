// The stock table screen (show_stock): every product's stock, most urgent
// first. The filter buttons call show_stock again THROUGH THE HOST, so the
// server re-checks the user's token and company on every click. The tool's
// name is fixed here: the data can never make the widget call anything else.
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { Badge, DataTable, type Row } from "./components/data-table";
import { Status, textOf, useWidget, type ToolResult } from "./widget";

interface Product {
  sku: string;
  name: string;
  unit: string;
  unit_cost: number | null;
  on_hand: number;
  reorder_level: number;
  reorder_qty: number;
  supplier: string | null;
  status: "ok" | "low" | "out";
}
interface StockData {
  products: Product[];
  total: number;
  filter: string;
}

const FILTERS = [
  { status: "all", label: "All" },
  { status: "needs_reorder", label: "Needs reorder" },
  { status: "out", label: "Out of stock" },
] as const;

function StockTable() {
  const state = useWidget<StockData>("Stockroom stock table");
  const [data, setData] = useState<StockData | null>(null);
  const [status, setStatus] = useState<string>("all");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A new result from the model replaces whatever the buttons loaded.
  useEffect(() => {
    if (state.data) setData(state.data);
    if (state.input && typeof state.input.status === "string") setStatus(state.input.status);
  }, [state.data, state.input]);

  if (!data) return <Status state={state} />;

  async function choose(next: string) {
    if (!state.app) return;
    setBusy(true);
    setError(null);
    try {
      const result = (await state.app.callServerTool({ name: "show_stock", arguments: { status: next } })) as ToolResult;
      if (result.isError) setError(textOf(result));
      else {
        setData(result.structuredContent as unknown as StockData);
        setStatus(next);
      }
    } catch (err) {
      setError(`Couldn't load the stock: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  const needing = data.products.filter((p) => p.status !== "ok").length;
  return (
    <main>
      <h1>Stock</h1>
      <div className="tabs" role="group" aria-label="Filter">
        {FILTERS.map((f) => (
          <button key={f.status} aria-pressed={status === f.status} disabled={busy} onClick={() => choose(f.status)}>
            {f.label}
          </button>
        ))}
      </div>
      <DataTable
        title={`${data.total} product(s), ${data.filter}`}
        note={needing ? `${needing} at or below the reorder level. Ask "reorder what's low" to open the reorder form.` : "Everything shown is above its reorder level."}
        empty="No products match this filter."
        columns={[
          { key: "sku", label: "SKU", format: "text" },
          { key: "name", label: "Product", format: "text" },
          { key: "on_hand", label: "On hand", format: "count" },
          { key: "reorder_level", label: "Reorder at", format: "count" },
          { key: "status", label: "Status", format: "text", render: (r) => <Badge value={String(r.status)} /> },
          { key: "supplier", label: "Supplier", format: "text" },
        ]}
        rows={data.products as unknown as Row[]}
      />
      {error && <p className="note error">{error}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StockTable />);
