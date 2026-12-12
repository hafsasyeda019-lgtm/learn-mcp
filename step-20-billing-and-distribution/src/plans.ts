// Step 20: the plans and what each one may use. Kept in one import-free file
// so the tools, the usage meter, the workflow re-checks and the tests all
// agree on the same numbers.
//
// The limits are per company, per calendar month (UTC). Calls count every
// tool call after the plan check, including reads. Reports count
// generate_sales_report and start_sales_report. Imports count
// bulk_import_orders runs, not CSV rows (the row limit is separate in
// imports.ts).

export const PLAN_NAMES = ["free", "pro", "team"] as const;
export type Plan = (typeof PLAN_NAMES)[number];

export interface PlanLimits {
  calls: number;
  reports: number;
  imports: number;
  yearEndReports: boolean;
  label: string;
  price: string;
}

export const PLAN_LIMITS: Record<Plan, PlanLimits> = {
  free: {
    calls: 1_000,
    reports: 10,
    imports: 0,
    yearEndReports: false,
    label: "Free",
    price: "Free",
  },
  pro: {
    calls: 25_000,
    reports: 250,
    imports: 100,
    yearEndReports: true,
    label: "Pro",
    price: "USD 49 a month",
  },
  team: {
    calls: 100_000,
    reports: 1_000,
    imports: 500,
    yearEndReports: true,
    label: "Team",
    price: "USD 199 a month",
  },
};

export const isPlan = (value: unknown): value is Plan => typeof value === "string" && (PLAN_NAMES as readonly string[]).includes(value);

export type MeteredKind = "report" | "import";

// Which tools cost what. Every call costs one call; a few also cost a report
// or an import. A new tool is metered as a call without being added here.
export function meterOf(tool: string): MeteredKind | null {
  if (tool === "generate_sales_report" || tool === "start_sales_report") return "report";
  if (tool === "bulk_import_orders") return "import";
  return null;
}

export function planLabel(plan: Plan): string {
  return PLAN_LIMITS[plan].label;
}

// The upgrade the model should offer: the next plan up, or Team for Team.
export function nextPlan(plan: Plan): Plan {
  return plan === "free" ? "pro" : "team";
}
