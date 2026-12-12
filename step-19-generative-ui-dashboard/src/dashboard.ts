// Step 19: show_dashboard, the intent-driven dashboard (generative UI).
//
// The split of work (book lesson 20.10, "approved parts"):
//   - The MODEL reads what the user wants and picks 1 to 6 panels from the
//     fixed list below, with a period and a few filters. It never sends a
//     figure, a row, HTML or SQL.
//   - The SERVER fills every panel: from Neon (one transaction, the caller's
//     company, row-level security), the user's draft in their Durable Object,
//     their latest bulk import, and their latest report run. So a number on
//     the screen can't be invented, and can't come from another company.
//   - The WIDGET (widgets/src/dashboard.tsx) knows only five components:
//     kpi, table, chart, form and report (plus a plain message). Each panel
//     kind below is turned into one of them here, so a new kind of panel
//     usually needs no new browser code.
import { z } from "zod";
import type { Tx } from "./db";
import { getImportStatus } from "./imports";
import { monthsOf, reportStatus, statusText as reportText, type ReportStatus } from "./reports";
import {
  catalogIsEmpty,
  answerQuestion,
  getOrderFormOptions,
  getSalesSummary,
  listOrders,
  orderFormOptions,
  resultRow,
  SUMMARY_GROUPS,
  type DateRange,
  type ResultRow,
} from "./sales-queries";
import type { TenantContext } from "./tenant";
import { DATA_NOTE, quote } from "./untrusted";
import type { Draft } from "./user-state";

// ---- What the model can pick. One line each: it reads these to choose.

export const PANEL_HELP = {
  kpi: "number cards: orders, revenue and average order, compared with the period before when from and to are given",
  chart: "bar chart of revenue by group_by (month, product, customer, category or city); by month it also draws the company's target",
  forecast: "bar chart of the last six full months plus a simple estimate for the next three (ignores from and to)",
  orders_table: "table of individual orders, newest first, optionally for one customer or product",
  inactive_customers: "table of customers who ordered nothing in the period",
  unsold_products: "table of catalog products with no sales in the period",
  order_form: "form where the user enters a new order, prefilled with customer and items if they named them",
  draft: "table of the draft order the user is building",
  import_status: "progress of the user's latest bulk import, with the rows that failed",
  report_status: "the user's latest sales report run, when they ask what they left unfinished; never to follow a report you just started, because that report's own screen updates itself",
} as const;
export type PanelKind = keyof typeof PANEL_HELP;
export const PANEL_KINDS = Object.keys(PANEL_HELP) as [PanelKind, ...PanelKind[]];

export const MAX_PANELS = 6;
const FORECAST_BASE = 3; // the estimate is the average of this many full months
const FORECAST_SHOWN = 6; // full months shown before the estimate
const FORECAST_AHEAD = 3; // estimated months, starting with the current one

// One flat object per panel, not a union: every client and model handles it.
export const panelInput = z.object({
  kind: z.enum(PANEL_KINDS).describe("Which panel: " + PANEL_KINDS.map((k) => `${k} = ${PANEL_HELP[k]}`).join("; ") + "."),
  group_by: z.enum(SUMMARY_GROUPS).optional().describe("For chart only: what each bar is. Defaults to month."),
  customer: z.string().trim().min(1).max(200).optional().describe("For orders_table: only shops whose name or email contains this. For order_form: the customer to prefill."),
  product: z.string().trim().min(1).max(100).optional().describe("For orders_table only: only orders with a product whose name contains this."),
  items: z
    .array(
      z.object({
        product: z.string().trim().min(1).max(200).describe("The exact product name."),
        quantity: z.number().int().min(1).max(1000).describe("How many, 1 to 1000."),
      }),
    )
    .max(20)
    .optional()
    .describe("For order_form only: products to prefill, if the user named them."),
  limit: z.number().int().min(1).max(24).optional().describe("Most bars or rows in this panel, 1 to 24. Defaults to 12 for a chart, 10 for a table."),
});
export type PanelInput = z.infer<typeof panelInput>;

// ---- What the server sends back: each panel as one of the components.

const base = { kind: z.enum(PANEL_KINDS), title: z.string(), note: z.string().nullable() };
const format = z.enum(["text", "money", "count"]);

const kpiPanel = z.object({
  ...base,
  component: z.literal("kpi"),
  cards: z.array(
    z.object({
      label: z.string(),
      value: z.number(),
      format,
      previous: z.number().nullable().describe("The same figure for the period before, or null when there is none to compare."),
    }),
  ),
});
const chartPanel = z.object({
  ...base,
  component: z.literal("chart"),
  bars: z.array(z.object({ label: z.string(), value: z.number(), estimate: z.boolean().describe("True for a forecast bar, which is not a real sale.") })),
  target: z.number().nullable().describe("The company's monthly revenue target, or null."),
});
const tablePanel = z.object({
  ...base,
  component: z.literal("table"),
  columns: z.array(z.object({ key: z.string(), label: z.string(), format })),
  rows: z.array(resultRow),
  more: z
    .object({ filters: z.record(z.string(), z.string()), cursor: z.string() })
    .nullable()
    .describe("For the Load more button: list_orders' filters and cursor. null when every row is here."),
});
const formPanel = z.object({
  ...base,
  component: z.literal("form"),
  options: orderFormOptions,
  prefill: z.object({ customer: z.string().nullable(), items: z.array(z.object({ product: z.string(), quantity: z.number().int() })) }),
});
const reportPanel = z.object({ ...base, component: z.literal("report"), status: reportStatus });
// Nothing to show (no sales, no draft...), or this one panel could not be read.
const messagePanel = z.object({ ...base, component: z.literal("message"), text: z.string() });

export const panelOutput = z.discriminatedUnion("component", [kpiPanel, chartPanel, tablePanel, formPanel, reportPanel, messagePanel]);
export type Panel = z.infer<typeof panelOutput>;

// ---- Dates, as YYYY-MM-DD text in UTC.

const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addMonths = (month: string, n: number) => iso(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + n, 1)).slice(0, 7);
const lastDay = (month: string) => iso(Date.parse(`${addMonths(month, 1)}-01`) - DAY);

// The period just before this one, of the same length. Whole months move by
// months (July to September is compared with April to June, not with "the 92
// days before"); anything else moves by days.
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const [first, last] = [from.slice(0, 7), to.slice(0, 7)];
  if (from.endsWith("-01") && to === lastDay(last)) {
    const months = monthsOf({ from: first, to: last }).length;
    return { from: `${addMonths(first, -months)}-01`, to: lastDay(addMonths(last, -months)) };
  }
  const days = Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
  return { from: iso(Date.parse(from) - days * DAY), to: iso(Date.parse(from) - DAY) };
}

// ---- Building the panels.

export interface DashboardDeps {
  tenant: TenantContext;
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
  target: () => Promise<number | null>; // the playbook's monthly revenue target
  draft: () => Promise<Draft | null>; // the caller's own draft (Durable Object)
  report: () => Promise<ReportStatus | null>; // the caller's latest report run
  today: string; // YYYY-MM-DD
}

const GROUP_TITLES = { month: "Revenue by month", product: "Revenue by product", customer: "Revenue by customer", category: "Revenue by category", city: "Revenue by city" } as const;
const num = (v: unknown) => Number(v ?? 0);
const round2 = (n: number) => Math.round(n * 100) / 100;

const ORDER_COLUMNS = [
  { key: "order_ref", label: "Order", format: "text" },
  { key: "order_date", label: "Date", format: "text" },
  { key: "customer", label: "Customer", format: "text" },
  { key: "city", label: "City", format: "text" },
  { key: "units", label: "Units", format: "count" },
  { key: "total", label: "Total", format: "money" },
] as const;

export async function buildPanels(deps: DashboardDeps, panels: PanelInput[], range: DateRange): Promise<Panel[]> {
  const wants = (kind: PanelKind) => panels.some((p) => p.kind === kind);
  const byMonth = panels.some((p) => p.kind === "chart" && (p.group_by ?? "month") === "month");

  // First, what doesn't live in the sales tables. If the draft or the report
  // can't be read, only that panel says so; the others still show.
  const [target, draft, report] = await Promise.all([
    byMonth ? deps.target() : null,
    wants("draft") ? deps.draft().catch(() => "failed" as const) : null,
    wants("report_status") ? deps.report().catch(() => "failed" as const) : null,
  ]);

  const { orgId } = deps.tenant;
  // Then everything in Neon, one panel after another in ONE transaction with
  // the company set, so all the panels use one connection.
  return deps.run(async (tx) => {
    const out: Panel[] = [];
    for (const p of panels) out.push(await buildPanel(tx, p));
    return out;
  });

  async function buildPanel(tx: Tx, p: PanelInput): Promise<Panel> {
    const { kind } = p;
    const message = (title: string, text: string): Panel => ({ kind, component: "message", title, note: null, text });

    switch (kind) {
      case "kpi": {
        const totals = async (r: DateRange) => (await answerQuestion(tx, orgId, "average_order_value", r, 1))[0] ?? {};
        const now = await totals(range);
        const before = range.from && range.to ? previousPeriod(range.from, range.to) : null;
        const then = before ? await totals(before) : null;
        const card = (label: string, key: string, format: "money" | "count") => ({ label, value: num(now[key]), format, previous: then ? num(then[key]) : null });
        return {
          kind,
          component: "kpi",
          title: "Key numbers",
          note: before ? `Compared with ${before.from} to ${before.to}.` : null,
          cards: [card("Revenue", "revenue", "money"), card("Orders", "orders", "count"), card("Average order", "average_order_value", "money")],
        };
      }

      case "chart": {
        const group = p.group_by ?? "month";
        const { rows } = await getSalesSummary(tx, orgId, group, range, p.limit ?? 12);
        if (!rows.length) return message(GROUP_TITLES[group], "No sales in this period.");
        const bars = rows.map((r) => ({ label: String(r[group] ?? "(none)"), value: num(r.revenue), estimate: false }));
        const line = group === "month" ? target : null;
        return { kind, component: "chart", title: GROUP_TITLES[group], note: line ? "The line marks the monthly target." : null, bars, target: line };
      }

      case "forecast": {
        // A deliberately simple, explainable estimate: the average of the last
        // three FULL months. Months without sales count as zero.
        const thisMonth = deps.today.slice(0, 7);
        const shown = monthsOf({ from: addMonths(thisMonth, -FORECAST_SHOWN), to: addMonths(thisMonth, -1) });
        const rows = await answerQuestion(tx, orgId, "monthly_revenue", { from: `${shown[0]}-01`, to: lastDay(shown[shown.length - 1]) }, FORECAST_SHOWN);
        if (!rows.length) return message("Sales forecast", "There are no sales in the last six full months, so there is nothing to estimate from.");
        const revenue = new Map(rows.map((r) => [String(r.month), num(r.revenue)]));
        const actual = shown.map((m) => ({ label: m, value: revenue.get(m) ?? 0, estimate: false }));
        const average = round2(actual.slice(-FORECAST_BASE).reduce((sum, b) => sum + b.value, 0) / FORECAST_BASE);
        const ahead = Array.from({ length: FORECAST_AHEAD }, (_, i) => ({ label: addMonths(thisMonth, i), value: average, estimate: true }));
        return {
          kind,
          component: "chart",
          title: "Sales forecast",
          note: `Estimate: the average of the last ${FORECAST_BASE} full months. It ignores seasons and orders already placed this month.`,
          bars: [...actual, ...ahead],
          target: null,
        };
      }

      case "orders_table": {
        const filters = { ...range, customer: p.customer, product: p.product };
        const page = await listOrders(tx, orgId, filters, undefined, p.limit ?? 10);
        if (!page.orders.length) return message("Orders", "No orders match.");
        // Only the filters that were given, for the widget's Load more call.
        const given = Object.fromEntries(Object.entries(filters).filter((e): e is [string, string] => e[1] !== undefined));
        const rows = page.orders.map(({ lines: _lines, ...row }) => row);
        return { kind, component: "table", title: "Orders", note: null, columns: [...ORDER_COLUMNS], rows, more: page.nextCursor ? { filters: given, cursor: page.nextCursor } : null };
      }

      case "inactive_customers": {
        const rows = await answerQuestion(tx, orgId, "inactive_customers", range, p.limit ?? 10);
        if (!rows.length) return message("Quiet customers", (await catalogIsEmpty(tx, orgId, "customers")) ? "The company has no customers yet." : "Every customer ordered in this period.");
        const columns = [
          { key: "customer", label: "Customer", format: "text" as const },
          { key: "city", label: "City", format: "text" as const },
          { key: "last_order_date", label: "Last order", format: "text" as const },
        ];
        return { kind, component: "table", title: "Quiet customers", note: "No orders in this period.", columns, rows, more: null };
      }

      case "unsold_products": {
        const rows = await answerQuestion(tx, orgId, "products_never_sold", range, p.limit ?? 10);
        if (!rows.length) return message("Unsold products", (await catalogIsEmpty(tx, orgId, "products")) ? "The company has no products yet." : "Every product sold in this period.");
        const columns = [
          { key: "product", label: "Product", format: "text" as const },
          { key: "category", label: "Category", format: "text" as const },
          { key: "list_price", label: "List price", format: "money" as const },
        ];
        return { kind, component: "table", title: "Unsold products", note: "No sales in this period.", columns, rows, more: null };
      }

      case "order_form": {
        const options = await getOrderFormOptions(tx, orgId);
        if (!options.customers.length || !options.products.length) return message("New order", "Your company has no customers or products yet, so there is nothing to order.");
        return { kind, component: "form", title: "New order", note: "Nothing is saved until you press Create order.", options, prefill: { customer: p.customer ?? null, items: p.items ?? [] } };
      }

      case "draft": {
        if (draft === "failed") return message("Draft order", "Your draft could not be read just now. Try again in a moment.");
        if (!draft) return message("Draft order", "There is no draft order.");
        const columns = [
          { key: "product", label: "Product", format: "text" as const },
          { key: "quantity", label: "Quantity", format: "count" as const },
        ];
        return { kind, component: "table", title: "Draft order", note: `For ${draft.customer ?? "(no customer yet)"}. Not placed yet.`, columns, rows: draft.items, more: null };
      }

      case "import_status": {
        const s = await getImportStatus(tx, deps.tenant);
        if (!s) return message("Latest import", "You haven't started any imports yet.");
        const card = (label: string, value: number) => ({ label, value, format: "count" as const, previous: null });
        const reasons = s.failures_by_reason.map((f) => `${f.rows} x ${f.reason}`).join("; ");
        return {
          kind,
          component: "kpi",
          title: `Latest import: ${s.state}`,
          note: s.refused_reason ?? (reasons ? `Why rows failed: ${reasons}` : null),
          cards: [card("Imported", s.rows_done), card("Failed", s.rows_failed), card("Waiting", s.rows_waiting)],
        };
      }

      case "report_status": {
        if (report === "failed") return message("Sales report", "Your report could not be read just now. Try again in a moment.");
        if (!report) return message("Sales report", "You haven't started any sales reports yet.");
        return { kind, component: "report", title: "Sales report", note: null, status: report };
      }
    }
  }
}

// ---- The same panels as text: for the model, and for clients without widgets.

// Text in a row may have been written by someone else (a customer's name), so
// it is quoted; numbers are shown as they are.
const rowText = (row: ResultRow) => "- " + Object.entries(row).map(([k, v]) => `${k}: ${typeof v === "string" ? quote(v) : (v ?? "none")}`).join(", ");

export function panelText(p: Panel): string {
  const head = `## ${p.title}${p.note ? `\n${quote(p.note)}` : ""}\n`;
  switch (p.component) {
    case "kpi":
      return head + p.cards.map((c) => `- ${c.label}: ${c.value}${c.previous === null ? "" : ` (period before: ${c.previous})`}`).join("\n");
    case "chart":
      return head + p.bars.map((b) => `- ${quote(b.label)}: ${b.value}${b.estimate ? " (estimate)" : ""}`).join("\n") + (p.target ? `\nMonthly target: ${p.target}` : p.title === GROUP_TITLES.month ? "\nMonthly target: none set by the company. Say so if the user asks; never state one from elsewhere." : "");
    case "table":
      return head + p.rows.map(rowText).join("\n") + (p.more ? "\n(More rows: the table has a Load more button; list_orders pages through them.)" : "");
    case "form":
      return head + `The order form is open with ${p.options.customers.length} customer(s) and ${p.options.products.length} product(s). The order is created only when the user presses Create order.`;
    case "report":
      return head + reportText(p.status);
    case "message":
      return head + p.text;
  }
}

export const dashboardText = (title: string, period: string, currency: string, panels: Panel[]) =>
  [`Dashboard ${quote(title)}, ${period}. Money is in ${currency}. The user sees these panels on screen, so don't repeat every row.`, ...panels.map(panelText), DATA_NOTE].join("\n\n");
