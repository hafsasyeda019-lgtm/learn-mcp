# Step 06 notes: Production data tools on Neon (Hyperdrive, writes, row-level security)

Live `/mcp` URL: https://learn-mcp-step-06.f7671825.workers.dev/mcp

> **Server status (15 December 2026):** this server is live again at the URL above. I had deleted its first sign-in database or Hyperdrive connection to stay under Cloudflare's free limit of 10 while building later steps, so I redeployed the same code on a second free Cloudflare account, with its D1 sign-in database and a Hyperdrive connection to the same Neon branch. The old `hafsasyeda019.workers.dev` address no longer works. Accounts made before 15 December are not on this server, so sign up again to test it.


## Setup
- step-06 is connected to the live Worker, while step-06-dev is used for local development and testing.
- Sign-in data is stored in D1, and sales data is stored in Neon through Hyperdrive only.
- Migrations 005 and 006 were successfully applied to both branches.

## Two roles (least privilege)

| Role | Used by | Can do |
|---|---|---|
| `neondb_owner` | migrations, seed script, test setup | change the schema; on Neon it has **BYPASSRLS** |
| `stockroom_app` | the Worker (through Hyperdrive) | read and write rows of the business tables only; **NOBYPASSRLS**, no CREATE, no TRUNCATE |

`stockroom_app` is made in a SQL migration, not in the Neon console, because a console role joins
`neon_superuser` and gets BYPASSRLS. `test/security.test.ts` fails if `rolbypassrls` is ever true.

## Hyperdrive

- A pool of open connections near the Worker. A new `pg.Client` per request now talks to that pool,
  so it no longer pays for a fresh TLS connection to Singapore every time.
- **Query caching is off** (`--caching-disabled`). A cache keys on the SQL text and parameters only.
  It can't see `app.tenant_id`, so it could return company A's cached answer to company B.
- Locally, `wrangler dev` and the tests connect straight to `step-06-dev` as `stockroom_app`
  (the connection string is in the git-ignored `.env` and `.dev.vars`).
- How to confirm requests go through Hyperdrive: Cloudflare dashboard → Storage & databases →
  Hyperdrive → `learn-mcp-step-06` → Metrics shows queries and connections after using the tools.

## Row-level security

- On all five business tables plus `staging.flat_sales`: `ENABLE` and `FORCE ROW LEVEL SECURITY`,
  and one policy for all roles:
  `USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (same)`.
- `USING` hides other companies' rows from reads, updates and deletes. `WITH CHECK` refuses writing
  a row for another company.
- **Fails closed:** with no company set, `current_setting(..., true)` is NULL, so no row matches.
- `forTenant()` in `src/db.ts` is the only place that opens a transaction. It runs
  `set_config('app.tenant_id', $1, true)` with the company from the verified token. The `true` makes it
  last for this transaction only, so a pooled connection never carries the company into the next request.
- Gaps closed (lesson 19.10): no role may `TRUNCATE` (RLS doesn't apply to it); the connector can reach
  no SECURITY DEFINER function, unsafe view or materialized view; "not found" reads the same whether a
  row is missing or belongs to another company; errors and logs never contain rows.

## New tools

- `list_orders`: filters (dates, customer, product) and a **cursor** (a bookmark of the last order seen)
  for the next page. Max 25 per page.
- `get_sales_summary`: totals by month, product or customer, reusing step 5's queries.
- `create_order`: the only tool that writes. Order and lines in **one transaction**; `unit_price` is copied
  from today's list price. Unknown customer or product → clear error, and nothing is saved.
  Annotations: not read-only, not destructive, not idempotent.

## Which check catches which bug

I planted each bug, ran the tests, then removed it.

| Planted bug | Data matrix (`data-matrix.test.ts`) | Query check (`query-check.test.ts`) |
|---|---|---|
| 1. A policy with `WITH CHECK (true)` on `categories` | **Caught**: "B can't write a row for A" failed | not its job |
| 2. `get_sales_summary` run outside `forTenant` | **Caught**: "A sees its own rows" failed (expected 245, got 0: no company set, so nothing visible) | not its job |
| 3. Sales queries with no `org_id` in the WHERE clause | **Not caught**: all 42 passed, because RLS still hid company B's rows | **Caught**: 11 tests failed |

Why the query check catches bug 3: it runs every query twice for company A while company B also has data.
Once through `forTenant` as `stockroom_app`, and once as `neondb_owner` (BYPASSRLS) with no company set.
If a query forgets its own `org_id` filter, the owner run also counts B's rows, so the answers differ.
The two guards protect each other: RLS stops a forgotten filter from leaking, and the query check stops
us from depending on RLS alone.

## Tests

`npm test`: 116 tests in 7 files pass (sign-in, CIMD, sales tools, new order tools, data matrix,
query check, database security settings).

## Try it in Claude and ChatGPT

1. "Show me our latest orders." Then: "Show the next page."
2. "Show Al-Noor Traders' orders in November."
3. "Give me a sales summary by product for this year."
4. "Record an order for Al-Noor Traders: 2 A5 Notebooks and 1 Stapler."
5. "Show our latest orders" again: the new order is at the top.

## Practice questions

Practice: 1 B, 2 C, 3 C, 4 D, 5 B, 6 D, 7 D, 8 C, 9 A, 10 B. Score: 7/10 (missed 3, 6 and 9).

## Reflection

- **What I learned:** Today I learned about the cache leak, and about row-level security as a second guard.
- **What was hard and how I got past it:** The connection strings were hard. I got past it by following the steps one at a time.
- **What I will learn next on my own:** Next time, I will try to understand the code on my own.
