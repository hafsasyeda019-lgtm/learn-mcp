// Table: rows under named columns. React shows every value as TEXT, never as
// HTML, so a product called <script> is just shown, not run.
import type { ReactNode } from "react";
import { Panel, show, type Format, type PanelProps } from "./panel";

export type Row = Record<string, string | number | boolean | null>;
export interface Column {
  key: string;
  label: string;
  format: Format;
  // Optional: draw this cell yourself (a status badge, for example).
  render?: (row: Row) => ReactNode;
}

export function DataTable({ title, note, columns, rows, empty }: PanelProps & { columns: Column[]; rows: Row[]; empty?: string }) {
  const align = (c: Column) => (c.format === "text" ? undefined : "num");
  return (
    <Panel title={title} note={note}>
      {rows.length === 0 ? (
        <p className="note">{empty ?? "Nothing to show."}</p>
      ) : (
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
              {rows.map((row, i) => (
                <tr key={i}>
                  {columns.map((c) => (
                    <td key={c.key} className={align(c)}>
                      {c.render ? c.render(row) : show(row[c.key] as string | number | null, c.format)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

// A small coloured label with its meaning in words, so it never depends on colour alone.
export function Badge({ value }: { value: string }) {
  const words: Record<string, string> = {
    ok: "OK",
    low: "Low",
    out: "Out",
    pending_approval: "Waiting for approval",
    approved: "Approved",
    sent: "Sent",
    received: "Received",
    rejected: "Rejected",
    cancelled: "Cancelled",
    late: "Late",
  };
  return <span className={`badge ${value}`}>{words[value] ?? value}</span>;
}
