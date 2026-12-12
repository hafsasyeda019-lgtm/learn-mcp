// Step 09: the widgets (step 14 adds the fourth, Report progress), served as MCP Apps UI resources.
//
// How a tool gets a screen (book lesson 20.3):
//   1. Each widget is a resource with a ui:// address and the MCP Apps mime
//      type (text/html;profile=mcp-app). Its text is the whole page.
//   2. A tool names that address in its metadata (_meta.ui.resourceUri), via
//      registerAppTool in index.ts.
//   3. When the model calls the tool, the host reads the resource, shows the
//      page in a sandboxed frame, and passes the tool's result into it.
// A host that doesn't support MCP Apps ignores the metadata and shows the
// tool's text instead, so every tool still returns a text answer.
//
// The pages are built from widgets/ by `npm run build:widgets` (React, one
// self-contained file each). They hold no data: data only ever arrives
// through a tool result, which the server scoped to the caller's company.
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "../dist/widget-html";

export const WIDGETS = {
  ordersTable: { uri: "ui://stockroom/orders-table.html", page: "orders-table", name: "Orders table" },
  salesChart: { uri: "ui://stockroom/sales-chart.html", page: "sales-chart", name: "Sales chart" },
  orderForm: { uri: "ui://stockroom/order-form.html", page: "order-form", name: "Order form" },
  // Step 14: progress, then the finished report (generate_sales_report, get_report_status).
  taskStatus: { uri: "ui://stockroom/task-status.html", page: "task-status", name: "Report progress" },
  // Step 19: the panels the model picked (show_dashboard).
  dashboard: { uri: "ui://stockroom/dashboard.html", page: "dashboard", name: "Dashboard" },
  // Step 20: the company plan and this month's usage (get_my_plan).
  plan: { uri: "ui://stockroom/plan.html", page: "plan", name: "Company plan" },
} as const;

// The tool metadata that links a tool to its widget.
export const widgetMeta = (uri: string) => ({ ui: { resourceUri: uri } });

export function registerWidgets(server: McpServer): void {
  for (const w of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      w.name,
      w.uri,
      {
        description: `The Stockroom ${w.name.toLowerCase()} screen. The host shows it with the linked tool's result.`,
        // No csp.connectDomains or resourceDomains: the page loads nothing
        // from outside and reaches no network. All data comes through tools.
        _meta: { ui: { prefersBorder: true } },
      },
      async () => ({
        contents: [{ uri: w.uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[w.page], _meta: { ui: { prefersBorder: true } } }],
      }),
    );
  }
}
