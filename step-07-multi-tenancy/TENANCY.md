# TENANCY.md: how Stockroom keeps companies apart

> ✏️ Draft written with Claude. Read it, check it against the code, and reword anything you'd say differently.

Stockroom serves many small distributors on a shared plan and one large retailer that wants its own database and sign-in. One deployment (`learn-mcp-step-07`) serves them all. This record compares the ways to keep their data apart, gives the decision, lists every place the server touches company data, and records the cross-tenant test results.

## 1. The three isolation models

| | **Pool**: shared tables + row-level security | **Bridge**: a schema per company | **Silo**: a database (or Neon project) per company |
|---|---|---|---|
| **Isolation** | Logical. Every row has `org_id`; Postgres policies hide other companies' rows. A bug in a policy could leak. | Better: separate tables, but the same database, roles and connection pool. A wrong `search_path` could leak. | Strongest: separate database and connection string. A query can't reach another company's data at all. |
| **Cost** | Lowest. One database for everyone, idle companies cost nothing. | Low, but the catalog grows with every company. | Highest. Each database has its own compute and storage. On Neon's free plan, projects and branches are limited. |
| **Migrations** | Run once. | Run once per schema (N times), and they can drift. | Run once per database (N times), and they can drift. |
| **Noisy neighbours** | One heavy company slows everyone sharing the database. Needs per-company limits. | Same as pool: shared compute. | None: each company has its own compute. |
| **Backups and restore** | One backup. Restoring one company means restoring only its rows. | Per-schema dump is possible but awkward. | Per company, easy: restore or branch just their database. |
| **Compliance** | Hard to promise "your data is physically separate". | Somewhat better. | Easy to promise separation, data residency or deletion of everything for one company. |

## 2. Decision

- **Most companies: pool** (shared tables with row-level security, from step 6). It's cheap, one migration covers everyone, and step 6's forced RLS plus the query check give two guards.
- **Enterprise tier: silo**. A company on the enterprise tier gets a dedicated Neon database, `stockroom_enterprise`, reached through its own Hyperdrive config (`HYPERDRIVE_ENTERPRISE`, caching off). It's what the large retailer is paying for: separate data, no noisy neighbours, and per-company backups.
- **Bridge: not used.** It costs nearly as much work as the silo (N migrations) without the silo's guarantees.
- To stay on the free plan, the dedicated database lives on the same Neon branch as the shared one (a branch can hold several databases). A real second enterprise customer would get its own Neon project, so its compute is separate too.
- Row-level security stays on in the dedicated database as well. The same migrations run on every tenant database (`npm run db:migrate:all`), so the shared and dedicated databases never drift apart.

## 3. How the tenant is found and carried

- **Where the company comes from.** Only from the verified access token's `org_id` claim. The user picks the company on the company page when they connect, so a token speaks for one company for its whole life. No tool switches companies: `list_my_companies` tells the user to reconnect instead.
- **One tenant context per request** (`src/tenant.ts`): `{ orgId, userId, role, tier }`. On every request, one D1 query checks the user is still a member, reads their current role, and reads the company's tier from the `tenant` table. A removed member or a demoted admin loses access on their next call, not when their token runs out.
- **Membership decides which company's data, the role decides what you may do.** Admin-only tools check `role` on the server, on every call.
- **The tenant router** (`tenantConnection` in `src/db.ts`) is the only place that turns the context into a database: shared tier goes to `HYPERDRIVE`, enterprise to the binding named in its tenant row (only names on an allow list are accepted). If the dedicated database isn't configured, it fails with an error and never falls back to the shared database. Tools only ever call `run(...)` and can't tell which tier they're on.
- **The tenant table lives in D1**, beside `member`, because the server needs both in one query before it knows which business database to open. It holds routing data only, never business data.

## 4. Every place the server touches company data

| Place | How it gets the tenant |
|---|---|
| Sales tools: `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order`, `get_order` | `forTenant(env, tenant, ...)`: the router picks the database, `set_config('app.tenant_id', orgId, true)` for one transaction, and every query also filters by `org_id` |
| `get_company_settings`, `update_company_settings` | Neon `company_settings` table (RLS, migration 007), through `forTenant`; cached in Workers KV under `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, deleted on every update |
| `list_my_companies` | D1, filtered by the token's `userId` |
| `list_company_members`, `invite_member`, `remove_member` | D1 `member` and `invitation`, always filtered by the token's `orgId`; admin role checked first |
| Logs | One JSON line per request whose fields start with `org`, then `user`, `tier` and `requestId`. Never rows or tokens |
| Resources and prompts | This server has none since step 5 (it only has tools), so there are no resource URIs to scope. If one is added, its handler must take the tenant from the same context |
| Later steps | `tenantObjectName(ctx)` for Durable Objects (`org:<orgId>:user:<userId>`), and a `TenantEnvelope` (`{ orgId, userId, requestId }`) on every queue message, Workflow run, task and event, re-checked by the handler |

## 5. Members and invitations

- Better Auth's organization endpoints expect a signed-in **browser session**, not the connector's OAuth token. So `invite_member` and `remove_member` check the caller's admin role themselves (from the tenant context) and write the same D1 rows Better Auth's adapter writes.
- `invite_member` returns an `/accept-invitation?id=...` link for the admin to send. The invitee signs in on that page, and Better Auth's accept-invitation endpoint checks that **the signed-in user's email matches the invitation and is verified** (`requireEmailVerificationOnInvitation: true`).
- **Limit:** the server sends no email, so nothing verifies an email address yet. Until an email provider is added (or SSO, where the identity provider vouches for the email), an operator must mark the invitee's email verified by hand. Without the "verified" rule, anyone who signed up first with the invited address could take the invitation.
- `remove_member` refuses removing yourself or the last admin, and answers "nobody with that email is a member of your company" the same way whether the person doesn't exist or belongs to another company.

## 6. Cross-tenant test results

`test/tenancy/` runs with `npm test`. Company A is on the shared tier, company B on the enterprise tier, and both have the same 245 demo orders. Result on the step-07-dev branch: **all 138 tests pass** (9 files), including every attempt below failing as it should.

| Attempt | Result |
|---|---|
| A guesses B's new order reference with `get_order` | Refused: "No order SO-0246 was found in your company" (same text as a missing order) |
| A passes B's `org_id` / `user_id` as a tool argument | Ignored: A still gets only A's 245 orders |
| Any tool's input schema has a company or user ID field | None of the 13 tools has one |
| A's settings change shows up for B (KV and Neon) | No: B keeps PKR; the cache keys are `org:<A>:settings` and `org:<B>:settings` |
| A query with its `WHERE` clause removed, as the connector role with company A set (shared and dedicated database, and with no company set) | RLS blocks it: 245 of A's rows, 0 others; 0 rows in B's dedicated database; 0 rows with no company set |
| A switches its session to B's company | Refused by Better Auth (not a member) |
| A's admin removes a member of B | Refused: "Nobody with the email ... is a member of your company" |
| A user in two companies connects to each in turn | Picker shown; each token sees only its chosen company, on that company's database |
| A removed member calls again | HTTP 403 on the very next call |
| A demoted admin calls an admin tool | 403 error on all four admin tools on the next call |
| Someone else, or the invitee with an unverified email, accepts an invitation | Both refused (403); accepted only after the email is verified |
