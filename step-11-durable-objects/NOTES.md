# Step 11 notes: Per-User State with Durable Objects

Live `/mcp` URL: https://learn-mcp-step-11.hafsasyeda019.workers.dev/mcp

## Setup

- Neon branches: `step-10 → step-11 → step-11-dev`. `step-11` is what the live Worker uses; `step-11-dev` is for local dev and the tests. To stay under the free plan's 10 branches I deleted `step-10-dev` and `test` (earlier steps are committed and tagged).
- New resources: D1 `learn-mcp-step-11-auth`, KV `learn-mcp-step-11-cache`, Hyperdrive `learn-mcp-step-11` and `learn-mcp-step-11-enterprise` (caching off). The free plan allows 10 Hyperdrive configs, so I deleted step 06's config: step 06's code is safe on GitHub (tag `step-06-done`), but its live server can no longer reach its data.
- New Durable Object class `UserState`, bound as `USER_STATE` in `wrangler.jsonc`, with a migration (`tag: v1`, `new_sqlite_classes: ["UserState"]`).
- New Neon migration: `010_order_draft_id.sql` (an `orders.draft_id` column and a unique index on `(org_id, draft_id)`), run on both tenant databases of both branches.
- Companies: Claude is "syeda hafsa's company" (shared tier); ChatGPT is "miss naqvi's company" (enterprise tier, its own database).

## What changed

- `src/user-state.ts`: the `UserState` Durable Object, one per signed-in user in a company. It holds:
  - the **draft order** (customer, products and quantities, a `draft_id`, when it last changed);
  - the **rate-limit log** (the times of the last minute's write calls);
  - an **alarm** that clears a draft untouched for 24 hours.
  Everything is written to the object's own storage, never kept in class fields, because an idle object is evicted from memory.
- New tools: `add_to_draft`, `view_draft` (read-only), `clear_draft` and `submit_draft`. `submit_draft` uses the existing `createOrder` logic, stores the draft's id with the order, and clears the draft only after the order is saved.
- Every write tool (`create_order`, `update_company_settings`, `invite_member`, `remove_member`, `add_policy_document`, `update_company_playbook` and the three draft writers) checks the rate limit first: at most 20 write calls per user per minute.
- The `/mcp` handler is still the stateless `createMcpHandler`. The Durable Object holds application state per user, not an MCP session (the old `McpAgent` made one Durable Object per MCP session).

## Tenant isolation

- Each object is named `org:<orgId>:user:<userId>` with step 07's `tenantObjectName`, from the verified token. No tool takes a user or company ID, so the model can't reach anyone else's draft or count.
- A name part containing `:` is refused, so a crafted ID can't imitate another name.
- Tested: the same user ID in two companies gets two different objects, and a draft in one is not visible in the other; another user's `view_draft` never shows my draft. The cross-tenant suite from step 07 still passes.

## Safe to retry

If `submit_draft` saves the order but fails before clearing the draft, a retry finds the order by `draft_id` and returns it (`already_placed: true`) instead of creating a second one. The unique index also stops two parallel submits of one draft. Tested by putting the same draft back after a submit and submitting again: one order, same reference.

## What I tested in the apps

| App | Company | Draft order | Rate limit |
| --- | --- | --- | --- |
| Claude | syeda hafsa's company | Built over several messages, placed as SO-0246 (3 lines). The draft was still there when I asked for it in a brand-new chat. | 30 `add_to_draft` calls: 20 succeeded, 10 refused. `clear_draft` straight after was refused too, so Claude waited and retried. |
| ChatGPT | miss naqvi's company | Placed as SO-0246: 3 A5 Notebook, 2 Stapler, 1 Sticky Notes, total 31.45. "Show my draft again" found no draft. | 20 calls succeeded, 10 refused. The exact error: "Rate limit reached: you can make at most 20 changes per minute, and nothing was changed. Wait 7 seconds, then try the same call again." |

Screenshots: `claude.png` to `claude-7.png`, `chatgpt.png` to `chatgpt-8.png`.

**ChatGPT gotcha:** at first ChatGPT still had the step 10 tool list. It said the connector "isn't currently available" and only *pretended* to build a draft in the chat (nothing reached my server). After refreshing the connector and starting a new chat, it called the real tools. The order in Neon (`draft_id` set) proves the real run.

The rate limit is also proven in `test/user-state.test.ts` with 25 truly simultaneous calls: exactly 20 pass.

## Tests

`npm test`: 211 tests in 14 files pass, including the new `test/user-state.test.ts` (16 tests: naming and isolation, 20 of 25 simultaneous writes, the window refilling after a minute, separate counts per user, the alarm clearing an old draft and keeping a recent one, the draft flow end to end, the safe retry, a bad product keeping the draft, a missing customer, the 21st write refused through the tools).

## Practice questions

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 D, 7 A, 8 B, 9 C, 10 C, 11 A, 12 B, 13 A, 14 C, 15 D

Score: 14/15. Missed 11 (a new Durable Object class needs a `migrations` entry in the Wrangler config with `new_sqlite_classes`, not a Neon SQL migration).

## Reflection

- What I learned: I learned about Durable Objects, and that one user ID (with the company) gets one object, so each user has their own draft order.
- What was hard and how I got past it: There was no hard part, because I am now used to it and am just learning new ideas and features.
- What I will learn next on my own: I will try to work out the things I can't understand on my own, rather than asking Claude.
