// The screen for list_orders: the library's table, with Load more.
import { createRoot } from "react-dom/client";
import { useMemo } from "react";
import { DataTable, ORDER_COLUMNS, type Row } from "./components/data-table";
import { Status, useWidget } from "./widget";

function OrdersTable() {
  const state = useWidget<{ orders: Row[]; nextCursor: string | null }>("Stockroom orders table");
  const { data, input } = state;
  // The same filters the model used, plus the bookmark for the next page.
  const more = useMemo(() => {
    if (!data?.nextCursor) return null;
    const { cursor: _old, ...filters } = input ?? {};
    return { filters, cursor: data.nextCursor };
  }, [data, input]);
  if (!data) return <Status state={state} />;
  if (data.orders.length === 0) return <p className="note">No orders match these filters.</p>;
  return (
    <main>
      <DataTable title="Orders" columns={ORDER_COLUMNS} rows={data.orders} more={more} app={state.app} />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
