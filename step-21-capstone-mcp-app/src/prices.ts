// Prices are for managers only (a client asked for this: "the shop assistant
// should see quantities and availability, not purchase prices, profit or the
// stock value"). Queries always load the full numbers; these functions blank
// them out for staff at the edge, so every tool and screen hides the same
// fields and a new tool can reuse them.

import type { DashboardData, PoDetail, PoSummary, ProductRow, ReorderSuggestion } from "./inventory";

export const PRICES_HIDDEN_NOTE = "Prices and stock value are shown to managers only.";

export const productForStaff = (p: ProductRow): ProductRow => ({ ...p, unit_cost: null });

export const poSummaryForStaff = (o: PoSummary): PoSummary => ({ ...o, total: null });

export const poDetailForStaff = (po: PoDetail): PoDetail => ({
  ...po,
  total: null,
  items: po.items.map((i) => ({ ...i, unit_cost: null, amount: null })),
});

export const reorderForStaff = (s: ReorderSuggestion): ReorderSuggestion => ({
  ...s,
  items: s.items.map((i) => ({ ...i, unit_cost: null })),
});

export const dashboardForStaff = (d: DashboardData): DashboardData => ({
  kpis: { ...d.kpis, stock_value: null, open_order_value: null },
  needs_reorder: d.needs_reorder.map(productForStaff),
  open_orders: d.open_orders.map(poSummaryForStaff),
  value_by_supplier: [],
});
