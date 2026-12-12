// Step 13: the Workflow's name, in one place. cloudflare.config.ts declares the
// Workflow and its binding with it. No imports here except the Worker names,
// so the config file can load it (like queue-names.ts).
//
// The step number keeps later steps (which copy this code) from sharing this
// step's Workflow: each step's runs stay with its own Worker. Step 18: staging
// and production each get their own Workflow too.
export const salesReportWorkflow = (worker: string) => `${worker}-sales-report`;

// The class name the Worker exports (src/index.ts) and the binding points at.
export const SALES_REPORT_CLASS = "SalesReportWorkflow";
