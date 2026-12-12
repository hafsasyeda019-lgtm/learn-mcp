# Cross-client test plan (step 18)

Run against **production**: `https://learn-mcp-step-18.busterblocking.workers.dev/mcp`, signed in as the admin of my company. Same plan for every release; run it on staging first when a change touches tools or widgets.

**How to run it.** One NEW chat per section, connector on. Mark each cell `PASS`, or write what happened. Write tools ask to confirm: answer **no** unless the row says otherwise, so production data stays as it is. The server's own record of each call is in Workers Logs (Cloudflare dashboard, second account, `learn-mcp-step-18`, Observability): check a FAIL there before blaming the client.

**After every redeploy:** disconnect and reconnect the connector (Claude and ChatGPT cache the tool list), then start a new chat.

## 0. Connect

| Check | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Add the connector with the `/mcp` URL, sign in, approve the consent screen | not run | not run | not run |
| The tool list shows the tools (32) | not run | not run | not run |
| A second test user in ANOTHER company sees none of my company's orders | not run | not run | not run |

## 1. Sales data (read-only)

| Tool | Prompt | Widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| get_sales_summary | How did we do month by month this year? | sales chart | PASS | not run | PASS |
| list_orders | Show me the latest orders. | orders table | PASS | not run | PASS |
| get_order | What's in order SO-0042? | - | not run | not run | not run |
| describe_schema | What tables and columns does our sales data have? | - | not run | not run | not run |
| answer_business_question | Which customers haven't ordered anything in the last three months? | - | not run | not run | not run |
| find_products | A shop wants something to keep receipts organised. What do we sell for that? | - | not run | not run | not run |
| search_sales_policy | What's our policy on refunds for damaged stock? (answer cites a document) | - | PASS | not run | PASS |

## 2. Orders and the draft

| Tool | Prompt | Widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| open_order_form | Open the order form for Noor Traders. | order form | PASS | not run | PASS |
| create_order | Order 3 A5 Notebooks for Noor Traders, dated today. (say no) | - | not run | not run | not run |
| add_to_draft | Add 10 gel pens to the order I'm building. | - | not run | not run | not run |
| view_draft | What's in my draft order so far? | - | not run | not run | not run |
| submit_draft | That draft looks right. Place it. (say no) | - | not run | not run | not run |
| clear_draft | Throw away my draft order. | - | not run | not run | not run |
| bulk_import_orders | Import this CSV: (two rows from evals/cases.json) (say no) | - | not run | not run | not run |
| get_import_status | Has my order import finished yet? | - | not run | not run | not run |

## 3. Company, people and skills

| Tool | Prompt | Widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| list_my_companies | Which company am I signed in to? | - | not run | not run | not run |
| list_company_members | Who is in our company account, and what role does each person have? | - | not run | not run | not run |
| invite_member | Invite ali@example.com as a member. (say no) | - | not run | not run | not run |
| remove_member | Remove sara@example.com from the company. (say no) | - | not run | not run | not run |
| get_company_settings | What is our sales alert threshold set to? | - | not run | not run | not run |
| update_company_settings | Change our sales alert threshold to 1000. (say no) | - | not run | not run | not run |
| get_company_playbook | How does our company want the monthly sales review written up? | - | not run | not run | not run |
| update_company_playbook | Add "always mention the top city" to our playbook. (say no) | - | not run | not run | not run |
| add_policy_document | Add this rule to our policies: "Free delivery over 5,000." (say no) | - | not run | not run | not run |
| compare_designs | Compare two layouts for the sales dashboard. | - | not run | not run | not run |

## 4. Reports, tasks and events

| Tool | Prompt | Widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| generate_sales_report | Make me a sales report from January to March 2026. | task status | PASS | not run | PASS |
| start_sales_report | Start this year's year-end sales report so I can approve it. | - | not run | not run | not run |
| get_report_status | Is my sales report ready? | - | not run | not run | not run |
| confirm_sales_report | Yes, go ahead with that report. | - | not run | not run | not run |
| approve_report | Approve the report. | - | not run | not run | not run |
| cancel_sales_report | Cancel the report I just started. | - | not run | not run | not run |
| list_recent_events | What's new? Any orders or targets hit recently? | - | not run | not run | not run |

## 5. Host behaviour

| Check | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Widgets follow light and dark theme | not run | not run | not run |
| A destructive tool asks before acting, and "no" changes nothing | not run | not run | not run |
| An error (for example order SO-9999) comes back as a clear message, not a crash | not run | not run | not run |

## Results

Date, version ID (`npx cf deployments list`), who ran it, and the screenshots saved as `claude.png` and `chatgpt.png` (more as `claude-02.png`, `chatgpt-02.png` and so on).
