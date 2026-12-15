# Step 07 notes: Multi-tenant MCP servers and databases

Live `/mcp` URL: https://learn-mcp-step-07.f7671825.workers.dev/mcp

> **Server status (15 December 2026):** this server is live again at the URL above. I had deleted its first sign-in database or Hyperdrive connection to stay under Cloudflare's free limit of 10 while building later steps, so I redeployed the same code on a second free Cloudflare account, with its D1 sign-in database, its KV cache and two Hyperdrive connections to the same Neon branch. The old `hafsasyeda019.workers.dev` address no longer works. Accounts made before 15 December are not on this server, so sign up again to test it.


## Setup

- step-07 is used by the live Worker, while step-07-dev is used for testing and development.
- Each branch has two databases: one shared and one dedicated for enterprise customers.
- Hyperdrive connects to both databases, D1 stores sign-in and company tier details, and KV caches company settings.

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
