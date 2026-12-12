# Intents: what a user asks, and the screen they get

The design of the dashboard (step 19). The user never opens a menu: the model reads the request, picks a tool and, for `show_dashboard`, the panels. The server fills them. Prompts for each row are in `evals/dashboard.json` (D01 to D10).

| # | The user wants to | Tool | Panels, in order | Skill |
| --- | --- | --- | --- | --- |
| 1 | Know how a period went ("how did we do last quarter?") | `show_dashboard` | `kpi`, `chart` by month, `chart` by product | - |
| 2 | Look ahead ("show me the sales forecast") | `show_dashboard` | `forecast`, `kpi` | - |
| 3 | Check the target ("are we on track?") | `show_dashboard` | `kpi`, `chart` by month (draws the playbook's target) | `company-playbook` (the target) |
| 4 | Get an overview of the business | `show_dashboard` | `kpi`, `chart` by month, `chart` by product, `chart` by customer | - |
| 5 | Find lost sales | `show_dashboard` | `inactive_customers`, `unsold_products` | - |
| 6 | Compare places and categories | `show_dashboard` | `chart` by city, `chart` by category | - |
| 7 | Prepare for a customer call | `show_dashboard` | `orders_table` for that customer, `chart` by product | - |
| 8 | See what sells and order it | `show_dashboard` | `chart` by product, `order_form` (its button calls `create_order`) | - |
| 9 | Pick up unfinished work | `show_dashboard` | `draft` (Durable Object), `import_status` (Queue), `report_status` (Workflow) | - |
| 10 | Run the month-end review | `show_dashboard`, then text | `kpi`, `chart` by product, `chart` by customer, `orders_table` | `monthly-sales-review` |

## When NOT to show a dashboard

- One chart answers it: `get_sales_summary` (the sales chart screen).
- One list of orders answers it: `list_orders` (the orders table screen).
- The user only wants to enter an order: `open_order_form`.
- A full report over several months: `generate_sales_report` (the report screen).
- One fact answers it: a sentence, no screen (`get_order`, `answer_business_question`, `search_sales_policy`).

## The component library

Ten kinds of panel, five components (`widgets/src/components/`). Every component takes `title` and `note`, then its own data; one that calls the server also takes `app`.

| Component | Panels that use it | Also used by |
| --- | --- | --- |
| KPI cards | `kpi`, `import_status` | sales chart screen, report |
| Bar chart | `chart`, `forecast` | sales chart screen, report |
| Table | `orders_table`, `inactive_customers`, `unsold_products`, `draft` | orders table screen |
| Form | `order_form` | order form screen |
| Report | `report_status` | report screen |

## Governance

- The model sends panel kinds, a period, filters and a heading. There is no field for a figure, a row, HTML or SQL: every number in a panel comes from the server.
- The heading is the model's own text, so a wrong claim could still be typed there. The tool's description forbids figures in it, and the panels below show the real ones.
- Every panel is filled for the company in the verified token, under row-level security. No panel takes a company or user ID. The draft and the import are the caller's own, not the whole company's.
- `show_dashboard` only reads. An order is written only by the form's button, through `create_order`, with its own scope, rate limit and checks.
- A forecast is marked as an estimate three ways: striped bars, the word "estimate", and a note that says how it was worked out.
