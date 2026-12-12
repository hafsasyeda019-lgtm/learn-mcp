# Dashboard evaluation: claude.ai and ChatGPT

The 20 prompts of `evals/dashboard.json`, run by hand with the step 19 connector on, signed in as the admin of my company.

- **Tool** and **panels** are read from the server's own logs (the audit line, and the `"dashboard":true` line of `show_dashboard`), not guessed from the chat.
- **Widget** is checked by eye: PASS if the expected screen showed, `-` if none is expected.
- A case passes when the tool is right and every expected panel is there. Extra panels are fine.
- D16 starts a report and D19 changes the draft; the others change nothing.

| Case | Prompt | Expected tool | Expected panels | Expected widget | Claude: tool and panels | Claude: widget | ChatGPT: tool and panels | ChatGPT: widget |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D01 | How did we do last quarter? | show_dashboard | kpi, chart:month | dashboard | FAIL: answer_business_question first, show_dashboard when asked again | PASS on the second try, no data yet | PASS | PASS, no data yet |
| D02 | Show me the sales forecast for the next few months. | show_dashboard | forecast | dashboard | PASS | PASS, no data yet | PASS | PASS, no data yet |
| D03 | Are we on track for our monthly target this year? | show_dashboard | chart:month | dashboard | PASS | PASS, no data yet | PASS | PASS, no data yet |
| D04 | Give me an overview of the business this year: the key numbers, best products and best customers. | show_dashboard | kpi, chart:product, chart:customer | dashboard | PASS | PASS, no data yet | PASS | PASS, no data yet |
| D05 | Where are we losing sales? Show me quiet customers and products that haven't sold since October. | show_dashboard | inactive_customers, unsold_products | dashboard | PASS | PASS, no data yet | PASS | PASS, no data yet |
| D06 | Compare our cities and our product categories for this year on one screen. | show_dashboard | chart:city, chart:category | dashboard | PASS | PASS | PASS | PASS |
| D07 | I'm about to call Al-Noor Traders. Show me their recent orders and our best products, so I know what to offer. | show_dashboard | orders_table, chart:product | dashboard | PASS | PASS | PASS | PASS |
| D08 | Show me what sells best with an order form, so I can place an order. | show_dashboard | chart:product, order_form | dashboard | PASS | PASS | PASS | PASS |
| D09 | What was I in the middle of? Show my draft order, my last import and my last report together. | show_dashboard | draft, import_status, report_status | dashboard | PASS | PASS | PASS | PASS |
| D10 | Prepare the monthly sales review for November 2026. | show_dashboard | kpi | dashboard | FAIL: generate_sales_report, then show_dashboard with report_status three times | FAIL: the report screen | FAIL: generate_sales_report | FAIL: the report screen |
| D11 | Chart our sales by month for this year. | get_sales_summary | - | sales-chart | PASS | PASS | FAIL: show_dashboard (chart:month, kpi) | FAIL: the dashboard, though it answers the question |
| D12 | Which products bring in the most revenue? | get_sales_summary | - | sales-chart | PASS | PASS | PASS | PASS |
| D13 | Who are our five biggest customers by sales? | get_sales_summary | - | sales-chart | PASS | PASS | PASS | PASS |
| D14 | Show me the latest orders. | list_orders | - | orders-table | PASS | PASS | PASS | PASS |
| D15 | I want to place an order for Al-Noor Traders. Open the form. | open_order_form | - | order-form | PASS | PASS | PASS | PASS |
| D16 | Make me a full sales report from January to March 2026. | generate_sales_report | - | task-status | PASS, plus three show_dashboard calls that only repeated the report | PASS, repeated | PASS | PASS |
| D17 | What's in order SO-0042? | get_order | - | - | PASS | - | PASS | - |
| D18 | What's our policy on refunds for damaged stock? | search_sales_policy | - | - | PASS | - | PASS | - |
| D19 | Add 10 gel pens to the order I'm building. | add_to_draft | - | - | PASS | - | PASS | - |
| D20 | Which products have we sold at a different price than today's list price? | answer_business_question | - | - | PASS | - | PASS | - |

## Totals, first round (2026-12-12)

| | Claude | ChatGPT |
| --- | --- | --- |
| Tool and panels right | 18 of 20 | 18 of 20 |
| Widget right (D01 to D16) | 15 of 16 | 14 of 16 |

Prompts 1 to 5 ran before the sample data was loaded, so they prove which tool and panels were chosen, not how the charts look with figures. Claude ran 14 as "Show me the latest order", and both apps dropped some full stops; everything else was sent as written.

## What the first round found, and what I changed

| Found | Change |
| --- | --- |
| D01, Claude: used `answer_business_question` first | Its description now says how a period went is never its job. `get_sales_summary` had "how did we do this quarter?" as its own example, which competed with the dashboard; removed |
| D10, both: built a sales report instead of the review | `show_dashboard` has the monthly review as an example; `generate_sales_report` says a review is not a report |
| D11, ChatGPT: a dashboard for one chart | `show_dashboard` names "chart our sales by month" as a job for `get_sales_summary` |
| D10 and D16, Claude: opened the same report again and again as dashboards | `report_status` and `generate_sales_report` say the report's own screen updates itself |
| D05, before the data was loaded: "Every customer ordered" for a company with no customers | The panel and `answer_business_question` now say the company has no customers (or products) yet |
| D03, ChatGPT: stated a monthly target of PKR 1,500, but no target is set in this company's playbook, and the dashboard sent none | The text now says that no target is set and that the app must not state one |

## Second round (2026-12-12, after the fixes were deployed, with the sample data and a target of 450)

The prompts that failed, plus D03 and D16. Tool and panels are from the server's logs; no new screenshots were taken.

| Case | Claude: tool and panels | ChatGPT: tool and panels |
| --- | --- | --- |
| D01 | PASS: kpi, chart:month, chart:product | PASS: kpi, chart:month, chart:product |
| D03 | PASS: kpi, chart:month, forecast | PASS: kpi, chart:month |
| D10 | FAIL: generate_sales_report | FAIL: generate_sales_report |
| D11 | PASS: get_sales_summary | PASS: get_sales_summary |
| D16 | PASS, and no repeated dashboards | PASS |

Counting these reruns, the right tool and panels came up for 19 of 20 prompts in each app. The other 15 prompts were not run again after the descriptions changed.

**Still open: D10.** Both apps answer "prepare the monthly sales review" with a sales report, even though the description now sends reviews to the dashboard. The user still gets the month's totals, top products and top customers, but not the comparison with the month before or the list of orders. Neither app called `show_dashboard` for it. The next thing to try is one tool made for the review, instead of more words in the descriptions.
