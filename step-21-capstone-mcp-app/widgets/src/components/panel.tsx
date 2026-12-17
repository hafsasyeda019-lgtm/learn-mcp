// Step 19: the frame every component of the library sits in.
//
// The library's one rule for props: every component takes `title` and
// `note` (both shown by this frame), then its own data. A component that
// calls the server also takes `app`, the connection to the chat.
import type { ReactNode } from "react";

export interface PanelProps {
  title: string;
  note?: string | null;
}

export function Panel({ title, note, children }: PanelProps & { children: ReactNode }) {
  return (
    <section className="panel">
      <h2>{title}</h2>
      {children}
      {note && <p className="note">{note}</p>}
    </section>
  );
}

export type Format = "text" | "money" | "count";

// Money carries no symbol: the dashboard's heading names the currency.
export function show(value: string | number | null | undefined, format: Format): string {
  if (value === null || value === undefined) return "none";
  if (typeof value === "string") return value;
  return format === "money" ? value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : value.toLocaleString();
}
