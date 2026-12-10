# Step 14 notes: Long-Running Work with Tasks

Live `/mcp` URL: https://learn-mcp-step-14.hafsasyeda019.workers.dev/mcp

## Setup

- Copied step 13 (already on the `cf` CLI). New names: Worker `learn-mcp-step-14`, queues `learn-mcp-step-14-order-imports` and `-dlq`, Workflow `learn-mcp-step-14-sales-report`, server version 0.14.0.
- **Neon: a new project.** My first project (`my-first-project`) hit the free plan's 10-branch limit, and its branches form one chain, so none could be deleted without breaking a later step. From step 14 on I use a new project, `stockroom-14-21`: its `production` branch is for local dev and tests, and its `step-14` branch is what the live server uses. All 13 migrations were run on both, so the new project starts with the full schema.
- New resources: D1 `learn-mcp-step-14-auth`, KV `learn-mcp-step-14-cache`, Hyperdrive `learn-mcp-step-14` and `learn-mcp-step-14-enterprise` (caching off), the two queues. To stay under the free plan's 10 D1 databases and 10 Hyperdrive configs I deleted step 04's D1 database and step 09's Hyperdrive configs (their code is safe on GitHub under their `step-NN-done` tags, but those live servers no longer work).
- New Neon migration `013_report_tasks.sql`: reports now have a `kind` (`year_end` from step 13, or `range`), a month range (`from_month`, `to_month`), progress counters (`total_orders`, `orders_read`), `confirmed_at`, and the new stages `awaiting_confirmation`, `completed` and `cancelled`. It only adds, so step 13's reports still work.
- Companies: Claude and ChatGPT both connected to "miss naqvi's company" (shared tier). My first sign-up also made "syeda hafsa's company"; both have the demo sales data.

## What MCP Tasks are

A normal tool call is "ask, wait, get the answer" in one go. A sales report takes seconds to minutes, and might need to ask the user something halfway. The **Tasks extension** (`io.modelcontextprotocol/tasks`) turns that into a ticket:

1. The client calls `generate_sales_report` and says, in the request's `_meta`, that it supports Tasks.
2. The server starts the work and answers at once with a **task** (`resultType: "task"`, a `taskId`, `status: "working"`, `pollIntervalMs: 3000`).
3. The client polls `tasks/get` with the `taskId`. The status is `working` (with progress), `input_required` (with the question to ask the user), `completed` (with the report as the tool's result), `failed` or `cancelled`.
4. It answers a question with `tasks/update`, and stops the work with `tasks/cancel`.

How it maps onto step 13: **taskId = Workflow instance ID = `run_id` in the `reports` table.** `tasks/get` reads our row in Neon plus the instance's status, `input_required` is the Workflow waiting in `step.waitForEvent`, `tasks/update` is `instance.sendEvent`, and `tasks/cancel` is `instance.terminate()`. Nothing is kept in the Worker's memory.

The MCP SDK (2.4.0) has no Tasks runtime yet, so `src/tasks.ts` registers the three methods itself, advertises the extension in `server/discover`, and only returns a task to a client that declared support. Lesson learned: the SDK moves `inputResponses` out of the request's params into `ctx.mcpReq.inputResponses` (it's a name the 2026-07-28 spec reserves), so `tasks/update` reads it from there.

## The report as a task

```
start (count orders) → [over 12 months: wait-for-confirmation → after-confirmation]
      → read-page-1 → pause → read-page-2 → … → compute-totals → save-report → completed
```

- **Progress is real:** every page updates `orders_read` out of `total_orders`, so the status says "Reading orders: 200 of 245" and a percentage.
- **Asking the user:** a range over 12 months stops in `input_required` and asks "Run it?" (an elicitation form with one yes/no field). Yes reads the orders; no, or no answer within a day, cancels it without reading anything.
- **Cancelling:** terminates the Workflow run and records who cancelled it. Cancelling a finished report changes nothing.

## The tools

- `generate_sales_report` (new, any member): a report for any run of months, at most 36. A client with Tasks gets a task; any other client gets a `run_id` and the progress screen.
- `get_report_status` (read-only): stage, progress, error and the report, for both kinds of report. Only reports of my company.
- `confirm_sales_report` and `cancel_sales_report` (new): the fallback for `tasks/update` and `tasks/cancel`, for clients without Tasks.
- `start_sales_report` and `approve_report`: step 13's year-end report, unchanged.
- **TaskStatus widget** (`widgets/src/task-status.tsx`): a progress bar that checks again every 3 seconds, Yes/No buttons for the question, a Cancel button, then the totals, a bar per month and the top products and customers. Only `generate_sales_report` shows it; `get_report_status` has no screen, because the first time Claude showed four copies of the same report, one per status check.

## Tenant isolation and authority at run time

- Every `tasks/*` call first finds the run **in the caller's company** (`WHERE org_id` plus row-level security). Another company's task ID, even a correct one, gets exactly the same "Task not found" error as a made-up ID, so it reveals nothing. There is no `tasks/list`.
- Who may do what: `tasks/get` and cancel, the starter or a company admin; `tasks/update` (answering the question), only the starter.
- After the confirmation wait, the run re-checks in D1 that the starter is **still a member** and that the answer came from them. If they were removed while it waited, it is **cancelled** with the reason, and no orders are read.

## Client support (Tasks)

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked 10 Dec 2026, lists **no Tasks support** in Claude (web, Desktop, Code) or ChatGPT yet. So neither app gets a task handle: both use the fallback (`run_id`, `get_report_status`, `confirm_sales_report`, `cancel_sales_report`) and the progress screen. The task path itself is proven by the tests below, which act as a client that does support Tasks.

## What I tested in the apps

Checked on the server (`reports` on the step-14 branch, "miss naqvi's company"):

| Test | Claude | ChatGPT |
| --- | --- | --- |
| Jan to Jun 2026 report | completed, 119 of 119 orders | completed, 119 of 119 orders |
| Jan 2025 to Dec 2026 (24 months) | asked "Run it?", confirmed, completed, 245 orders | the same |
| Start, then cancel | cancelled at 200 of 245 orders, "Cancelled by the person who started it." | the same |
| Another run ID | "No report with that run_id was found in your company" | the same |

ChatGPT lists each tool call it makes (one `generate_sales_report`, then a few `get_report_status` checks): that's polling, which Tasks would do in the background.

Screenshots: `claude.png` to `claude-5.png` and `chatgpt.png` to `chatgpt-9.png`.

## Tests

`npm test`: 258 tests in 17 files pass, including the new `test/tasks.test.ts` (15 tests). It acts as a client that supports Tasks and runs real Workflow instances in the local Workers runtime:
- `server/discover` advertises the extension; a client without it gets a normal result, and `-32021` from `tasks/get`;
- a task returns at once, shows real progress, and completes with the report as its result;
- an 18-month range goes to `input_required`, an answer to an unknown key is ignored, and a yes lets it finish; a no cancels it with nothing read;
- `tasks/cancel` terminates the Workflow run (and the `cancel_sales_report` fallback does the same);
- **authority at run time:** the starter is removed while the task waits in `input_required`, and the task is cancelled instead of continuing;
- only the starter can answer, not an admin of the same company;
- **tenant isolation:** another company's task ID is refused by `tasks/get`, `tasks/update` and `tasks/cancel` exactly like a made-up ID; a plain member can't see a colleague's task; an enterprise company's task runs in its own database.

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 B, 5 C, 6 A, 7 D, 8 C, 9 D, 10 A, 11 D, 12 C, 13 C, 14 B, 15 B

## Reflection

- **What I learned:** I learned how Tasks work with Workflows to manage long-running jobs.
- **What was hard and how I got past it:** Neon stopped me with "Branch limit reached" because my first project already had 10 branches. I got past it by making a new Neon project. Understanding how Tasks and Workflows work together was hard. I got past it by reading the questions carefully and understanding each situation.
- **What I will learn next:** I will learn how to use Tasks and Workflows in real projects.
