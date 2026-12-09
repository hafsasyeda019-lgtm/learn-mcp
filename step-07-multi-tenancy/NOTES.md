# Step 07 notes: Multi-tenant MCP servers and databases

Live `/mcp` URL: https://learn-mcp-step-07.hafsasyeda019.workers.dev/mcp

> ✏️ Draft written with Claude. Reword it in your own words before you commit.

## Setup

- Neon branches: `production → step-05 → step-06 → step-07 → step-07-dev`.
  `step-07` is what the live Worker uses; `step-07-dev` is for local dev and the tests.
- Each of those two branches holds **two databases**: `neondb` (shared tier) and
  `stockroom_enterprise` (the enterprise tier's dedicated database).
  `npm run db:migrate:all` applies the same migrations to both, on both branches.
- Two Hyperdrive configs, both caching off: `learn-mcp-step-07` (shared) and
  `learn-mcp-step-07-enterprise` (dedicated).
- Sign-in data: D1 `learn-mcp-step-07-auth`, now with a `tenant` table (company → tier).
- Settings cache: KV `learn-mcp-step-07-cache`, keys `org:<orgId>:settings`.

## What changed

- `src/tenant.ts`: one tenant context `{ orgId, userId, role, tier }` per request, plus
  `tenantKey()`, `tenantObjectName()` and the `TenantEnvelope` type for later steps.
- `src/db.ts`: the tenant router. Shared companies → shared database, enterprise → its own.
- New tools: `list_my_companies`, `get_company_settings`, `update_company_settings` (admin),
  `invite_member` (admin), `remove_member` (admin), `get_order`.
- `TENANCY.md`: the isolation-model comparison, the decision and the test results.

## Tests

`npm test`: 138 tests in 9 files pass, including `test/tenancy/` (cross-tenant suite).

## Which database did each company reach?

Cloudflare dashboard → Storage & databases → Hyperdrive: `learn-mcp-step-07` shows the shared
company's queries, `learn-mcp-step-07-enterprise` the enterprise company's. Workers Logs also
show one line per request with `org` and `tier`.

## Practice questions

Practice: 1 D, 2 A, 3 A, 4 C, 5 B, 6 C, 7 C, 8 B, 9 B, 10 C. Score: 7/10 (missed 2, 6 and 8).

I skipped the optional per-company SSO (instruction 6).

## Reflection

- **What I learned:** I learned to work with two companies in one server.
- **What was hard and how I got past it:** I would not say it was hard, but the challenging part was finding the company ids of users A and B. I got past it by following the steps carefully.
- **What I will learn next on my own:** I will try to understand each file's purpose on my own, and to understand the basic code very well.
