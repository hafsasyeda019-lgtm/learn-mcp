# Step 09 notes: Generative UI with MCP Apps

Live `/mcp` URL: https://learn-mcp-step-09.f7671825.workers.dev/mcp

> **Server status (15 December 2026):** this server is live again at the URL above. I had deleted its first sign-in database or Hyperdrive connection to stay under Cloudflare's free limit of 10 while building later steps, so I redeployed the same code on a second free Cloudflare account, with its D1 sign-in database, its KV cache and two Hyperdrive connections to the same Neon branch. The old `hafsasyeda019.workers.dev` address no longer works. Accounts made before 15 December are not on this server, so sign up again to test it.

## Setup

- Neon branches: `step-08 → step-09 → step-09-dev`. `step-09` is what the live Worker uses; `step-09-dev` is for local dev and the tests.
- New resources: D1 `learn-mcp-step-09-auth`, KV `learn-mcp-step-09-cache`, Hyperdrive `learn-mcp-step-09` and `learn-mcp-step-09-enterprise` (caching off).
- No new Neon migration in this step.

## What changed

- `widgets/`: three React widgets. `npm run build:widgets` (`scripts/build-widgets.ts`) uses Vite with `vite-plugin-singlefile` to turn each one into ONE self-contained HTML file (JavaScript and CSS inlined), because the chat's sandbox may not download anything. It runs on its own before `dev`, `deploy`, `test` and `typecheck`.
- `src/widgets.ts`: serves the pages as `ui://stockroom/orders-table.html`, `ui://stockroom/sales-chart.html` and `ui://stockroom/order-form.html`, with the MCP Apps mime type `text/html;profile=mcp-app`.
- Tools linked to a screen with `_meta.ui.resourceUri` (`registerAppTool` from `@modelcontextprotocol/ext-apps/server`):
  - `list_orders` → **OrdersTable**. Its "Load more" button calls `list_orders` again through the host (`app.callServerTool`).
  - `get_sales_summary` → **SalesChart** (bars drawn with plain HTML and CSS, no chart library).
  - `open_order_form` (new, read-only) → **OrderForm**. It sends the company's own customers and products. The form calls `create_order` back through the host when the user presses **Create order**.
- Every tool still returns a short text answer, so an app without widgets still works.
- Only the standard `@modelcontextprotocol/ext-apps` API is used (nothing Claude-only or ChatGPT-only). The theme follows the host (`useHostStyles`), and all data is shown as text by React, never as HTML.

## Tenant isolation

A widget never gets data on its own: it gets only the result of a tool call, and its own calls (`callServerTool`) go to `/mcp` with the same token. So every call re-checks the company, exactly as when the model calls it. `test/widgets.test.ts` shows that company B's order form never lists company A's customer, and that B can't create an order for A's customer.

## Prompts that pick each widget

| Prompt | Expected screen |
| --- | --- |
| "Show me last month's orders" | Orders table |
| "Chart our sales by month this year" | Sales chart |
| "Which products sell best?" | Sales chart (grouped by product) |
| "I want to place a new order" | Order form |

## Tests

`npm test`: 183 tests in 12 files pass, including the new `test/widgets.test.ts` (9 tests: the pages, the tool links, the text answers and the cross-tenant checks).

## Differences between Claude and ChatGPT

- All three widgets render in both apps, with the same React code: the orders table (Load more works), the sales chart and the order form. In ChatGPT the order form created SO-0246 through `create_order`, called back from the widget.
- The logs show how ChatGPT does it: it calls the tool, then reads the widget page with `resources/read` (e.g. `ui://stockroom/orders-table.html`), then the widget calls `create_order` itself. Every call came with B's token and ran as B's company (enterprise tier).
- ChatGPT sometimes answered from an old chat and drew its OWN table, chart and "confirm order" card from the data, without my widgets. A new chat with the step 09 connector fixed it. Claude showed my widgets every time.
- ChatGPT needed a refresh of the connector and a new chat after I swapped from step 08 to step 09, or it kept the old tools.
- Claude labels the widget with the connector and tool name ("step 9 · list_orders"); ChatGPT shows "Opened List orders".

## Practice questions

Practice: 1 A, 2 D, 3 C, 4 D, 5 A, 6 C, 7 D, 8 C, 9 D, 10 A. Score: 6/10 (missed 2, 6, 9 and 10).

## Reflection

- **What I learned:** A tool can declare a UI resource in its metadata, and the widget doesn't connect to the backend directly: it calls tools through the host.
- **What was hard and how I got past it:** ChatGPT didn't show my widgets at first because the step 8 connector was still connected. I got past it by removing that connector.
- **What I will learn next on my own:** I will try to create my own scenario and build UI pages for it.
