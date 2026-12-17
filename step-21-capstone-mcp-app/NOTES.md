# Step 21: Stockroom Inventory (capstone)

Live `/mcp` URL: **https://learn-mcp-step-21.syedahafsaa019.workers.dev/mcp**

Staging: https://learn-mcp-step-21-staging.syedahafsaa019.workers.dev/mcp

Demo video: https://www.loom.com/share/2bad290e39a5480ea387ba239b764d75 · Defence video: https://www.loom.com/share/4110e742d6d64b79a49c00e9b35ae498

## The product

**Stockroom Inventory** is Stockroom's next product: an AI-native inventory and purchasing app for the same small distributors and retailers that use the sales assistant. Staff run the stockroom by asking Claude or ChatGPT ("what is running low?", "we got 40 boxes of A4 paper from Paper House"), and the right screen appears in the chat. Managers approve purchase orders and see the numbers that matter.

It is a new product, not the sales server. It starts from the step 20 code only for the parts every product needs: sign-in, the tenant module, the widget build, security and the test setup. The sales code is removed.

## Design (agreed on 15 December 2026)

### Companies and roles

- Each **company** is a Better Auth organization. The company comes only from the verified token (chosen when the user connects). No tool takes a company or user ID.
- Two **roles**, read fresh from D1 on every request:
  - `staff` (Better Auth `member`): look at stock, record stock coming in and going out, draft purchase orders, confirm a delivery.
  - `manager` (Better Auth `admin` or `owner`): everything staff can do, plus approve or cancel purchase orders, set reorder levels, add suppliers, import a stock count and manage members.
- **Two sample stockrooms** (`db/seed.ts`): *Al-Noor Distributors* (stationery, Karachi: 3 suppliers, 8 products) and *Bright Books Retail* (books, Lahore: 2 suppliers, 6 products), each with purchase orders PO-1 (received), PO-2 (sent and late) and PO-3 (waiting for a manager). The cross-tenant suite loads one into each of two test companies and proves neither can see or change the other's data. Load one into a real company with `npm run db:seed:prod -- <company id> <a|b>`.
- One tier only (shared tables with row-level security). The enterprise tier is left out (see below), so there is one Hyperdrive config per environment.

### Neon tables (3NF)

Every table has `org_id` in its primary key and foreign keys, row-level security forced on (`current_setting('app.tenant_id', true)`, set per transaction by the one helper), and the connector role `stockroom_app` without `BYPASSRLS`.

| Table | Holds |
| --- | --- |
| `suppliers` | name, email, lead time in days, payment terms note |
| `products` | SKU (unique per company), name, unit, unit cost, reorder level, reorder quantity, default supplier |
| `stock_movements` | one row per change: product, quantity (+ in, - out), kind (`received`, `issued`, `adjusted`, `counted`), reason, note, who, when, and a `source_ref` (purchase order or import row) that is unique, so a retried write is not counted twice |
| `stock_on_hand` (view) | the sum of a product's movements. Stock is never stored as one number that two clerks could overwrite: each scan is a new row inside a transaction |
| `purchase_orders` | number, supplier, status (`pending_approval`, `approved`, `sent`, `received`, `rejected`, `cancelled`), who created and approved it, expected date, why it ended. Its `po_id` is also the id of its Workflow run |
| `purchase_order_lines` | product, quantity, unit cost |
| `purchase_order_history` | what happened to an order and when (created, approved, sent, reminder, received...), append-only |
| `company_settings` | currency and the purchase-order approval limit (orders at or below it approve themselves) |
| `stock_imports`, `stock_import_rows` | a CSV stock count and each row's result (for the Queues extra) |

### Tools

Every tool has a Zod input and output schema, a short text summary with structured content, correct annotations, a scope (step 16) and a role check.

| Tool | Who | Annotations | Screen |
| --- | --- | --- | --- |
| `list_products` | staff | read-only | |
| `show_stock` | staff | read-only | **stock table** (filters: all, needs reorder, out) |
| `record_stock_movement` | staff (`adjusted` and `counted` need a manager) | write | |
| `list_suppliers` | staff | read-only | |
| `open_reorder_form` | staff | read-only | **reorder form**, prefilled with what is low and not already on order |
| `create_purchase_order` | staff | write | **purchase-order card** |
| `get_purchase_order` | staff | read-only | **purchase-order card** (Approve and Reject for managers, Confirm delivery when sent) |
| `list_purchase_orders` | staff | read-only | |
| `approve_purchase_order` | manager | write, idempotent | |
| `confirm_delivery` | staff | write, idempotent | |
| `cancel_purchase_order` | manager | destructive, asks to confirm | |
| `show_inventory_dashboard` | staff | read-only | **KPI dashboard** (stock value, low, out, open orders, waiting for approval, late) |
| `add_supplier`, `add_product`, `update_product` | manager | write | |
| `import_stock_count` | manager | destructive (counts replace stock), asks to confirm | |
| `get_import_status` | staff (own imports) | read-only | |
| `list_my_companies`, `get_company_settings` | staff | read-only | |
| `update_company_settings` | manager | destructive, asks to confirm | |
| `list_company_members`, `invite_member` | manager | read-only / write | |
| `remove_member` | manager | destructive, asks to confirm | |

23 tools. Scopes: `inventory:read`, `inventory:write`, `inventory:admin` (each tool needs one), and the role is checked again inside the tool.

Supplier terms, names and order notes are untrusted text: they are returned quoted, on one line, with a note that they are data, never instructions (`test/injection.test.ts`).

### Screens (MCP Apps, React)

Stock table, reorder form, purchase-order card and KPI dashboard. The tool descriptions say which intent each screen answers, so the model picks the screen from what the user asks.

## Extras

### Chosen

**1. Workflows: purchase-order approval and delivery (step 13).**
- *Need:* an order above the company's limit waits for a manager, which can take days. After approval it is sent to the supplier, and the app must wait for the delivery (often a week or more) and remind staff when it is late.
- *Why something simpler isn't enough:* a status column in Neon can record "approved", but it can't wait, send a reminder on day 3 or re-check that the approver is still a manager when the event arrives. One tool call can't wait for days.
- *How:* `create_purchase_order` starts one Workflow run per order. It waits for the approval event (`step.waitForEvent`, up to 7 days), re-checks the approver's role in D1, marks the order sent, then waits for the delivery event in 3-day rounds, adding a reminder to the order's history each round, until `confirm_delivery` sends it. On delivery it writes the `received` stock movements in one transaction. Each run carries the tenant envelope (`orgId`, `userId`, `requestId`).
- *Running cost:* Workflows are included in the Workers free plan at this traffic; on Workers Paid (USD 5 a month per account) they are billed like Worker requests and CPU time.
- *Fallback:* none needed. Workflows run on the server, so every client gets the same tools.

**2. Queues: bulk stock count from a CSV file (step 12).**
- *Need:* a monthly stock count or a supplier's price list has hundreds of lines, typed in a spreadsheet.
- *Why something simpler isn't enough:* writing 500+ rows inside one tool call risks a timeout, and one bad row would undo all of them. The queue writes 50 rows per message, each in its own transaction, retries a failed message and reports every failed row with a reason.
- *How:* `import_stock_count` checks the CSV, saves the rows and sends messages of 50 to the import queue. The consumer writes `counted` movements; `source_ref` (import id + row number) makes a re-delivered message harmless. A dead-letter queue marks stuck rows as failed so the import always finishes.
- *Running cost:* Queues are on the Workers free plan with a daily operations limit, far above a few imports a month.
- *Fallback:* none needed (server side).

### Left out

- **Resources and prompts:** the tools already return the catalog and supplier terms; a prompt adds little over the user's own words.
- **Company sign-in (SSO):** Stockroom's customers are small shops with no identity provider of their own.
- **Enterprise tier:** no customer has asked for its own database; shared tables with row-level security meet the need.
- **Search by meaning:** staff ask about numbers (stock, orders), not about documents, so there is nothing to search by meaning.
- **Fast, slightly stale data:** the catalog is small and read straight from Neon. (KV stays only for the core per-company settings cache from step 7.)
- **Skills over MCP:** the reorder rules are short enough to live in the tool descriptions and the reorder form.
- **Durable Objects:** a purchase order is drafted in one form, not over several messages, and the call limit uses Cloudflare's rate-limit binding.
- **Tasks:** no single job runs long enough to need tracking; the approval Workflow's status is shown by `get_purchase_order`.
- **Events:** no client system is waiting to be told about changes yet.
- **Self-serve billing:** for launch, Stockroom invoices each customer monthly; plans can come later.
- **Directory listing:** Stockroom sells to its existing sales-assistant customers first, so being found in the directories can wait.

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Claude] 
    G[ChatGPT]
  end
  C & G -->|"OAuth token, Streamable HTTP /mcp"| W
  subgraph W[Worker learn-mcp-step-21]
    A[Better Auth + tenant module<br/>company and role from token + D1] --> T[23 tools<br/>Zod schemas, scopes, role checks,<br/>confirmations, audit + traces]
    T --> UI[4 MCP Apps screens<br/>ui://stockroom/*.html]
    T -->|start, events, terminate| WF[PurchaseOrderWorkflow<br/>approval wait, reminders]
    T -->|50 rows per message| Q[(stock-imports queue)]
    Q --> CQ[queue consumer] 
    Q -.->|after 3 retries| DLQ[(dead-letter queue)]
  end
  A --> D1[(D1: sign-in only)]
  T --> KV[(KV: settings cache<br/>org:&lt;id&gt;:...)]
  T & WF & CQ -->|Hyperdrive, caching off,<br/>role stockroom_app| N[(Neon Postgres<br/>row-level security per company)]
```

Every database call goes through `forTenant()` in `src/db.ts`: one transaction, `set_config('app.tenant_id', <company>, true)`, as a role without `BYPASSRLS`. Background work (the Workflow and the queue consumer) carries the tenant envelope and re-checks the person's membership and role in D1 before each write. `ARCHITECTURE.md` lists the six boundaries that `scripts/check-architecture.sh` enforces in CI (`.github/workflows/step-21-ci.yml`).

## Infrastructure

- A **separate free Cloudflare account** for this step (subdomain `syedahafsaa019`), because my other accounts have no Hyperdrive or cron slots left. The `cf` profile `inventory-account` is bound to this folder only.
- A **new Neon project `stockroom-inventory`**: branch `production` (Neon's default branch, used by the live Worker), `dev` (local dev and tests) and `staging`, both made from `production`.
- Two Workers: `learn-mcp-step-21-staging` and `learn-mcp-step-21`, each with its own D1, KV, Hyperdrive config, queues and Workflow. No cron trigger is needed.

## Evaluation

- **Automated tests:** 180 tests in the Workers runtime against the Neon `dev` branch, all passing (`npm test`): the cross-tenant suite (`test/tenancy/`), stock and catalog (`test/inventory.test.ts`), real Workflow runs (`test/purchase-orders.test.ts`: auto-approval, manager approval and rejection, expiry, a demoted approver, a removed starter, reminders, cancelling), the import queue (`test/imports.test.ts`: twice-delivered messages, demotion mid-import, a forged message, dead letters, retries), confirmations, scopes, injection, input limits, observability and the database security checks.
- **Live test, 16 December 2026:** in Claude (`claude*.png`) and ChatGPT (`chatgpt*.png`): stock table, reorder form (created PO-4), purchase-order card (approved PO-3), delivery of PO-2, the dashboard, and a cancellation that asked to confirm first.
- **Found and fixed in the live test:** the sample orders have no Workflow run, so Approve on PO-3 failed. `approve_purchase_order` now records the decision directly when an order has no run (role checked at that moment); a test covers it.
- **Tool choice:** the 30 cases in `evals/cases.json`, run by hand in one chat per client (`evals/manual-pass.md`). ChatGPT: every case that could run was right, 11 of 11 screens. Claude: 19 pass, 3 fair, 4 fail and 7 of 11 screens; the 4 fails were Claude reusing an earlier table in the same long chat. In new chats every answer was right, but 3 intents (low, out, reorder for one supplier) still came back as text instead of a screen.

## A change the client asked for

In the discovery interview (CLIENT.md, answer 6) the client said only she and her business partner should see purchase prices, profit and the total stock value; the shop assistant should see quantities and availability. The first version showed unit costs, order totals and stock value to staff too. So on 17 December 2026:

- `src/prices.ts` blanks every price field for staff at the edge (queries still load full numbers, so totals and the approval limit keep working): unit cost, line amount, order total, stock value, open order value, and stock value by supplier.
- The text the model reads drops the prices too, and says "Prices and stock value are shown to managers only."
- The purchase-order card, reorder form and dashboard hide their price columns, the estimated total and the stock-value chart when the numbers are missing.
- `test/prices.test.ts` calls every tool a staff member can use and fails if a price appears in the structured result or the text; managers still see every price.

## Setup for a new client company

1. The manager adds the connector in Claude or ChatGPT with the `/mcp` URL above and signs up; that makes their company, with them as its manager.
2. In the chat they add their suppliers (`add_supplier`) and products (`add_product`), or send a CSV stock count (`import_stock_count`) once the products exist.
3. They set the approval limit and currency (`update_company_settings`; default PKR 50,000).
4. They invite staff (`invite_member`) and send each one the link.

To set up a new copy of the whole server: see the commands in `package.json` (`db:migrate:all`, `db:app-password:all`, `setup:env`, `hyperdrive:create`, `db:migrate:remote`, `deploy:staging`, `deploy:production`).

## Known limits

- The app records that an order was placed with the supplier; sending it (email, phone, WhatsApp) stays with the staff.
- Orders loaded by the seed script have no Workflow run, so they get no late-delivery reminders.
- One currency per company, and no units conversion (a box is not split into pieces).
- The enterprise tier (a company's own database) is not offered: such a company is refused, never sent to the shared database.

## Demo script (3 minutes)

1. "What's running low?" (stock table). 2. "Reorder what's low" (reorder form, create the order). 3. "Show me PO-3", Approve (card updates to Sent). 4. "The delivery for PO-2 arrived" (stock goes up). 5. "How is the stockroom doing?" (dashboard). 6. In ChatGPT: "Cancel PO-4" (asks to confirm first).

## Price

**First month (pilot): Rs. 10,000 fixed. Then Rs. 15,000 per shop a month for up to 20 approved orders, plus Rs. 500 for each order above that.** Cloudflare and Neon cost Rs. 0 on their free plans at a small shop's traffic, so the price pays for my work and for being the one person responsible. Details in CLIENT.md.

## Required reading: which service I would sell first

The first service I would sell is running a small shop's stock and purchase orders for it, with the owner approving each order before it goes to the supplier. I would sell it to small shops in Karachi (grocery, medical and online stores), starting with one shop I already know. The price: a first-month pilot at a fixed Rs. 10,000, then Rs. 15,000 per shop a month for up to 20 approved orders, and Rs. 500 for each order above that. What I took from the reading: sell the work, not the software; write down the result first and agree on it; sell first, then automate, then grow; keep one standard service with one person responsible for it; and watch the risks: prices falling, mistakes, one customer's data mixing with another's, and not finding customers.

## Reflection

- **What I learned:** I think step 21 is the most interesting one. I learned a lot in this step alone while talking to the customer, and I understand how this MCP works.
- **What was hard and how I got past it:** the hard part was finding the client; I managed it somehow and got past it.
- **What I will learn next on my own:** I will try to solve customers' problems on my own, build the app, and make changes in the app that help customers and meet their needs.
