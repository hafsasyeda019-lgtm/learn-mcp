// Table: rows under named columns. React shows every value as TEXT, never as
// HTML, so a customer name with <script> in it is just shown, not run.
//
// `more` is only for orders: "Load more" calls list_orders through the host
// with the same filters and the next cursor. The tool's name is fixed here,
// so the data can never make the widget call anything else, and the server
// checks the user's token and company again on that call.
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { textOf, type ToolResult } from "../widget";
import { Panel, show, type Format, type PanelProps } from "./panel";

export type Row = Record<string, string | number | null>;
export interface Column {
  key: string;
  label: string;
  format: Format;
}
export interface More {
  filters: Record<string, unknown>;
  cursor: string;
}

export const ORDER_COLUMNS: Column[] = [
  { key: "order_ref", label: "Order", format: "text" },
  { key: "order_date", label: "Date", format: "text" },
  { key: "customer", label: "Customer", format: "text" },
  { key: "city", label: "City", format: "text" },
  { key: "lines", label: "Lines", format: "count" },
  { key: "units", label: "Units", format: "count" },
  { key: "total", label: "Total", format: "money" },
];

export function DataTable({ title, note, columns, rows, more, app }: PanelProps & { columns: Column[]; rows: Row[]; more: More | null; app: App | null }) {
  const [extra, setExtra] = useState<Row[]>([]);
  const [cursor, setCursor] = useState(more?.cursor ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A new result from the model starts the table again.
  useEffect(() => {
    setExtra([]);
    setCursor(more?.cursor ?? null);
    setError(null);
  }, [rows, more]);

  async function loadMore() {
    if (!app || !cursor) return;
    setLoading(true);
    setError(null);
    try {
      const result = (await app.callServerTool({ name: "list_orders", arguments: { ...more?.filters, cursor } })) as ToolResult;
      if (result.isError) {
        setError(textOf(result));
        return;
      }
      const page = result.structuredContent as unknown as { orders: Row[]; nextCursor: string | null };
      setExtra((old) => [...old, ...page.orders]);
      setCursor(page.nextCursor);
    } catch (err) {
      setError(`Couldn't load more rows: ${(err as Error).message}`);
    } finally {
      setLoading(false);
    }
  }

  const all = [...rows, ...extra];
  const align = (c: Column) => (c.format === "text" ? undefined : "num");
  return (
    <Panel title={title} note={note}>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} className={align(c)}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {all.map((row, i) => (
              <tr key={i}>
                {columns.map((c) => (
                  <td key={c.key} className={align(c)}>
                    {show(row[c.key], c.format)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {more && (
        <div className="row">
          <span className="note">
            {all.length} shown{cursor ? ", more available" : ""}
          </span>
          {cursor && (
            <button onClick={loadMore} disabled={loading}>
              {loading ? "Loading…" : "Load more"}
            </button>
          )}
        </div>
      )}
      {error && <p className="note error">{error}</p>}
    </Panel>
  );
}
