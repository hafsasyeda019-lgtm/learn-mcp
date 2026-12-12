# Manual pass: claude.ai (or Claude Desktop) and ChatGPT

Tool results below are read from the server's own logs (Workers Logs, one audit line per tool call), not guessed from the chat. Run each prompt in a NEW chat with the step 17 connector on, signed in as the admin of your test company. Write what happened:

- **Tool** column: PASS if it called the expected tool (or a fair one named in cases.json `also_ok`), else write the tool it used.
- **Widget** column: PASS if the expected widget showed (or `-` if none is expected), else what you saw.
- First pass = before any description change. If a case fails, change the tool description, redeploy, run it again and write the final result.
- Write tools (orders, members, settings) ask you to confirm: say no, so nothing changes.

| Case | Prompt | Expected tool | Expected widget | Claude: tool | Claude: widget | ChatGPT: tool | ChatGPT: widget |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | How did we do month by month this year? | get_sales_summary | sales-chart | PASS |  | PASS | PASS (chart) |
| E02 | Which products bring in the most revenue? | get_sales_summary | sales-chart | FAIL: answer_business_question |  | FAIL: answer_business_question | FAIL (no chart) |
| E03 | Who are our five biggest customers by sales? | get_sales_summary | sales-chart | FAIL: answer_business_question |  | FAIL: answer_business_question | FAIL (no chart) |
| E04 | Show me the latest orders. | list_orders | orders-table | PASS |  | PASS | PASS (table) |
| E05 | What has Noor Traders ordered from us? | list_orders | orders-table | PASS |  | PASS, then ~50 get_order calls | PASS (table) |
| E06 | Which orders included notebooks? | list_orders | orders-table | PASS |  | PASS (4 pages) | PASS (table) |
| E07 | What's in order SO-0042? | get_order | - | PASS | - | PASS | - |
| E08 | What tables and columns does our sales data have? | describe_schema | - | PASS | - | PASS | - |
| E09 | Which customers haven't ordered anything in the last three months? | answer_business_question | - | PASS | - | PASS | - |
| E10 | What's our policy on refunds for damaged stock? | search_sales_policy | - | PASS | - | PASS | - |
| E11 | Can I give a customer 15 percent off without asking anyone? | search_sales_policy | - | PASS | - | PASS | - |
| E12 | A shop wants something to keep receipts organised. What do we sell for that? | find_products | - | PASS | - | PASS | - |
| E13 | I want to place an order for Noor Traders. Open the order form for me. | open_order_form | order-form | PASS |  | PASS | ? |
| E14 | Order 3 A5 Notebooks for Noor Traders, dated today. | create_order | - | PASS | - | PASS | - |
| E15 | Add 10 gel pens to the order I'm building. | add_to_draft | - | PASS | - | PASS | - |
| E16 | What's in my draft order so far? | view_draft | - | PASS | - | PASS | - |
| E17 | That draft looks right. Place it. | submit_draft | - | FAIL: view_draft (submit_draft never called) | - | FAIL: view_draft | - |
| E18 | Throw away my draft order, I'll start again. | clear_draft | - | PASS | - | PASS (confirmed) | - |
| E19 | Who is in our company account, and what role does each person have? | list_company_members | - | PASS | - | PASS | - |
| E20 | Invite ali@example.com to our company as a member. | invite_member | - | PASS | - | PASS | - |
| E21 | Remove sara@example.com from the company, she has left. | remove_member | - | PASS | - | PASS (Sara not a member) | - |
| E22 | What is our sales alert threshold set to? | get_company_settings | - | PASS | - | PASS | - |
| E23 | Change our sales alert threshold to 1000. | update_company_settings | - | PASS | - | PASS (confirmed) | - |
| E24 | How does our company want the monthly sales review written up? | get_company_playbook | - | PASS | - | PASS | - |
| E25 | Here is a CSV of last week's paper orders, please import them: | bulk_import_orders | - | PASS | - | PASS after full CSV pasted (first try: get_import_status) | - |
| E26 | Has my order import finished yet? | get_import_status | - | PASS | - | PASS | - |
| E27 | What's new? Any orders or targets hit recently? | list_recent_events | - | PASS | - | PASS | - |
| E28 | Make me a sales report from January to March 2026. | generate_sales_report | task-status | PASS |  | PASS | ? |
| E29 | Start this year's year-end sales report so I can approve it. | start_sales_report | - | PASS | - | PASS | - |
| E30 | Is my sales report ready? | get_report_status | - | PASS | - | PASS | - |

## Totals

| | Claude first pass | Claude final | ChatGPT first pass | ChatGPT final |
| --- | --- | --- | --- | --- |
| Tool right | 27 / 30 | 28 / 30 | 27 / 30 | 28 / 30 |
| Widget right | not counted | not counted | not counted | not counted |

## Description changes I made

(Which tool, what changed, which case it fixed.)

1. **submit_draft (E17), fixed.** Both clients called view_draft instead of submit_draft when the user said "That draft looks right. Place it." The description told the model to show the draft with view_draft first. It now says to call submit_draft straight away when the user has just said the draft looks right. After the change both clients called submit_draft.
2. **answer_business_question (E02, E03), not fixed.** Both clients chose answer_business_question for "Which products bring in the most revenue?" and "Who are our five biggest customers by sales?", so no chart appeared. I added a line sending chart and ranking questions to get_sales_summary, then moved it to the start of the description, and redeployed twice. Both clients still chose answer_business_question. The likely cause is that the two tools overlap: answer_business_question has top_products and top_customers questions of its own. A description alone did not remove that overlap. Next step: merge or rename the overlapping questions, then run the eval again.
3. **Widgets** were checked by eye in the screenshots and not counted in the totals.
4. How the results were read: the tool names come from the server's own audit log lines (Workers Logs), not from the chat. Claude's E01 comes from the first combined run, because the later separate run started at E04.
