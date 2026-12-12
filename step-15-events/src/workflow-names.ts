// Step 13: the Workflow's name, in one place. cloudflare.config.ts declares the
// Workflow and its binding with it. No imports here, so the config file can
// load it (like queue-names.ts).
//
// The step number keeps later steps (which copy this code) from sharing this
// step's Workflow: each step's runs stay with its own Worker.
export const SALES_REPORT_WORKFLOW = "learn-mcp-step-15-sales-report";

// The class name the Worker exports (src/index.ts) and the binding points at.
export const SALES_REPORT_CLASS = "SalesReportWorkflow";
