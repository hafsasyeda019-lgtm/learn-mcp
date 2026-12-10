# Step 13 notes: Durable Jobs with Cloudflare Workflows

Live `/mcp` URL: https://learn-mcp-step-13.hafsasyeda019.workers.dev/mcp

## Setup

- Copied step 12 (already on the `cf` CLI, so no `cf migrate` this time). New names: Worker `learn-mcp-step-13`, queues `learn-mcp-step-13-order-imports` and `-dlq`, Workflow `learn-mcp-step-13-sales-report`.
- Neon: new branch `step-13` (from `step-12`) for the live server. The free plan allows 10 branches, and `step-05` can't be deleted because later branches were made from it, so I deleted `step-12-dev` and made only one branch. Local tests run on the `step-12` branch: they only add their own test companies, and migration 012 only adds a new table, so step 12's live server is unaffected.
- New resources: D1 `learn-mcp-step-13-auth`, KV `learn-mcp-step-13-cache`, Hyperdrive `learn-mcp-step-13` and `learn-mcp-step-13-enterprise` (caching off), the two queues. To stay under the free plan's 10 Hyperdrive configs I deleted step 08's two configs: step 08's code is safe on GitHub (tag `step-08-done`), but its live server can no longer reach its data.
- New Neon migration `012_sales_reports.sql`: the `reports` table (one row per run), with row-level security, on both tenant databases of both branches.
- Deploy lessons: the queues must exist before the first deploy (`cf queues create`), and the free plan refused a 30-day `defaultRetention` for the Workflow, so it uses the plan's default.
- Companies: both Claude and ChatGPT connected to "miss naqvi's company" (shared tier).

## Why a Workflow

A year-end report reads a whole year of orders and then waits, maybe for days, for a manager's approval. One tool call can't run that long, and a Worker keeps nothing in memory between requests. A **Workflow** runs the job as **named steps whose results Cloudflare saves**: if the Worker crashes or is redeployed, the run continues from the last saved step instead of starting over, and a failed step is retried.

```
start → read-page-1 → pause → read-page-2 → … → compute-totals → save-report
      → wait-for-approval (up to 7 days, no CPU) → publish
```

- `start`: the run must be in this company and belong to this user, who must still be a member.
- `read-page-N`: reads 100 orders and returns only that page's **totals** (by month, product and customer), never the raw rows, because saved step results have a size limit.
- `pause-after-page-N` (`step.sleep`, 2 seconds): spreads the load on the shared database and lets the model watch the progress.
- `compute-totals`: adds the pages together into the report.
- `save-report`: writes the report to `reports` and sets the stage to `awaiting_approval`.
- `wait-for-approval` (`step.waitForEvent`): the run sleeps until `approve_report` sends it the `report-approved` event, or 7 days pass (then it **expires**).
- `publish`: re-checks authority, then publishes or refuses.

## The tools

- `start_sales_report` (any member): records the run in Neon **first**, then starts the Workflow instance with the run ID as its ID and the tenant envelope as its params, and answers at once with the `run_id`.
- `get_report_status` (read-only): the stage, the Workflow's own status, pages read, any error with what to do next, and the report once it is saved. Only reports of the caller's company.
- `approve_report` (admins only): only for a run in the caller's company that is awaiting approval; sends the event to that run only.

## Safe to retry (idempotent)

- Every write is an `UPDATE` (or the first `INSERT`) keyed by (company, run ID), so a step that runs twice leaves the same one row.
- `read-page-N` uses keyset paging (orders after a given order id), so a retry reads exactly the same page.
- Step names are fixed (built from the page number, never the time), so a replay always finds the saved results.
- A finished run (published, refused, expired, failed) is never changed again, so a late retry can't undo an ending.
- If a step runs out of retries, a `record-failure` step marks the run failed with the reason, and `get_report_status` tells the model to start a new report.

## Tenant isolation and authority at run time

- Every run carries the step 07 tenant envelope (company, user, request) from the verified token. The company and the tier come from D1 when each step runs, never from tool input.
- The status and approval tools find a run only inside the caller's company (`WHERE org_id` plus row-level security). Another company's run ID, even a correct one, is "not found", and its Workflow is never asked.
- Right before publishing, the run re-checks in D1 that the **starter is still a member** and the **approver is still an admin**. If not, the report is **refused** with a reason.

## What I tested in the apps

| App | Company | Report | Result |
| --- | --- | --- | --- |
| Claude | miss naqvi's company | `7339ad09…` | 245 orders, revenue 5,427.15, awaiting approval → approved → published |
| ChatGPT | miss naqvi's company | `4fda2d8f…` | the same figures, awaiting approval → approved → published |

Checked in Neon (`reports` on the step-13 branch): both runs are `published`, read 4 pages (3 with orders, 1 empty), and name me as the approver. ChatGPT also started a second run (`dd8fc586…`) a few seconds after the first; nobody approved it, so it will **expire** after 7 days without being published.

Screenshots: `claude.png` to `claude-3.png` (started, awaiting approval with the figures, approved and published), `chatgpt.png` to `chatgpt-6.png` (the same in ChatGPT).

## Tests

`npm test`: 242 tests in 16 files pass, including the new `test/reports.test.ts` (12 tests). They run real Workflow instances in the local Workers runtime and control them with the test plugin's Workflow introspector:
- the report maths (orders counted once per month and customer, pages added together, all twelve months);
- a full run through the three tools: run ID at once, report built page by page and matching the sales tables, approved, published; approving twice is refused;
- a step that fails twice is retried and the report is still right;
- a step that keeps failing ends the run as failed, with the reason and what to do next;
- no approval in time: expired, nothing published;
- **authority at run time**: an admin approves, is demoted before the publish step runs, and the report is refused;
- a plain member can check a report but not approve it;
- an enterprise company's run is built in its own database; another company can't see or approve my run, even with its run ID, nor read it in raw SQL.

## Watching runs in the Cloudflare dashboard

In the Cloudflare dashboard, the Workflows page (in the Workers section) → `learn-mcp-step-13-sales-report`: each run (instance) with its status, every step, its attempts and saved result, and the time it spent waiting.

## Practice questions

Practice: 1 C, 2 B, 3 A, 4 D, 5 B, 6 B, 7 A, 8 C, 9 D, 10 C, 11 C, 12 A, 13 D, 14 B, 15 D

Score: 15/15.

## Reflection

- What I learned: Cloudflare Workflows make long-running, reliable processes possible by using durable steps.
- What was hard and how I got past it: Understanding how workflow replay, retries and saved steps work together. I got past it by following the steps one at a time.
- What I will learn next on my own: I will learn how to build and debug Cloudflare Workflows.
