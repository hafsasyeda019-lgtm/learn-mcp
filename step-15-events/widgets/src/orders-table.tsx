// OrdersTable: the screen for list_orders.
//
// The host passes list_orders' result in. "Load more" calls list_orders
// AGAIN through the host (app.callServerTool), with the same filters and the
// nextCursor. That call goes to /mcp with the user's own token, so the server
// checks the company again: the widget can never ask for another company.
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { money, Status, textOf, useWidget, type ToolResult } from "./widget";

interface Order {
  order_ref: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}
interface Page {
  orders: Order[];
  nextCursor: string | null;
}

function OrdersTable() {
  const state = useWidget<Page>("Stockroom orders table");
  const [orders, setOrders] = useState<Order[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  // A new result from the model replaces the table.
  useEffect(() => {
    if (!state.data) return;
    setOrders(state.data.orders);
    setCursor(state.data.nextCursor);
    setMoreError(null);
  }, [state.data]);

  async function loadMore() {
    if (!state.app || !cursor) return;
    setLoading(true);
    setMoreError(null);
    try {
      // The same filters the model used, plus the bookmark for the next page.
      const { cursor: _old, ...filters } = state.input ?? {};
      const result = (await state.app.callServerTool({ name: "list_orders", arguments: { ...filters, cursor } })) as ToolResult;
      if (result.isError) {
        setMoreError(textOf(result));
      } else {
        const page = result.structuredContent as unknown as Page;
        setOrders((old) => [...old, ...page.orders]);
        setCursor(page.nextCursor);
      }
    } catch (err) {
      setMoreError(`Couldn't load more orders: ${(err as Error).message}`);
    } finally {
      setLoading(false);
    }
  }

  if (!state.data) return <Status state={state} />;
  if (orders.length === 0) return <p className="note">No orders match these filters.</p>;

  return (
    <main>
      <h1>Orders</h1>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Order</th>
              <th>Date</th>
              <th>Customer</th>
              <th>City</th>
              <th className="num">Lines</th>
              <th className="num">Units</th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              // React shows these values as TEXT, never as HTML, so a
              // customer name with <script> in it is just shown, not run.
              <tr key={o.order_ref}>
                <td>{o.order_ref}</td>
                <td>{o.order_date}</td>
                <td>{o.customer}</td>
                <td>{o.city}</td>
                <td className="num">{o.lines}</td>
                <td className="num">{o.units}</td>
                <td className="num">{money(o.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="row">
        <span className="note">
          {orders.length} order(s){cursor ? ", more available" : ""}
        </span>
        {cursor && (
          <button onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        )}
      </div>
      {moreError && <p className="note error">{moreError}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
