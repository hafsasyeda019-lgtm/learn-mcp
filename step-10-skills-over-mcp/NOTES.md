# Step 10 notes: Skills over MCP

Live `/mcp` URL: https://learn-mcp-step-10.f7671825.workers.dev/mcp

> **Server status (15 December 2026):** this server is live again at the URL above. I had deleted its first sign-in database or Hyperdrive connection to stay under Cloudflare's free limit of 10 while building later steps, so I redeployed the same code on a second free Cloudflare account, with its D1 sign-in database, its KV cache and two Hyperdrive connections to the same Neon branch. The old `hafsasyeda019.workers.dev` address no longer works. Accounts made before 15 December are not on this server, so sign up again to test it.

Defence video: https://www.loom.com/share/219bd02c9f2440b2897a0fc37c5cae12

## Setup

- Neon branches: `step-09 → step-10 → step-10-dev`. `step-10` is what the live Worker uses; `step-10-dev` is for local dev and the tests. To stay under the free plan's 10 branches I deleted `step-08-dev` and `step-09-dev` (both steps are committed and tagged).
- New resources: D1 `learn-mcp-step-10-auth`, KV `learn-mcp-step-10-cache`, Hyperdrive `learn-mcp-step-10` and `learn-mcp-step-10-enterprise` (caching off).
- New Neon migration: `009_company_playbook.sql` (table `company_playbooks`, row-level security forced, run on both tenant databases).
- Companies: Claude is "miss naqvi's company" (enterprise tier, its own database); ChatGPT is "syeda hafsa's company" (shared tier).

## What changed

- `skills/monthly-sales-review/`: the SHARED skill. `SKILL.md` (name, description, then the steps: pick the month, read settings and playbook, `get_sales_summary` by month/product/customer, `list_orders`, write the review) and `references/report-template.md`. Same for every company; it holds no company's data.
- `company-playbook`: the PER-COMPANY skill. It has no folder: `src/playbook.ts` builds its `SKILL.md` for the caller's company from that company's row in `company_playbooks` (monthly target, product terms, sign-off steps, notes).
- `src/skills.ts`: serves both with the SDK's ready-made extension (`SkillsExtension` from `@modelcontextprotocol/server/ext/skills`). The SDK handles `skills/list`, `skills/get`, the `skill://` files for `resources/read`, the digests and the capability. I decide which skills each caller sees and the cache scope.
- New tools: `get_company_playbook` (anyone) and `update_company_playbook` (admins only, one-line entries, at most 5 terms (my change, was 10) and 8 steps). The tools let apps that don't load skills yet still use the playbook.
- The `.md` files ship inside the Worker as text (a `rules` entry in `wrangler.jsonc`).

## Tenant isolation

- The shared skill holds no company's data and only names tools that are already scoped to the caller's company.
- The playbook skill is built per request from the caller's company only (company from the verified token, read with `forTenant`, so row-level security applies). A company with no playbook doesn't see the skill at all.
- Everything the skills return has `cacheScope: "private"` and `ttlMs: 0`, because it depends on who asks: a shared cache must never hand one company's playbook to another.
- `test/skills.test.ts` proves company A never sees company B's playbook through `skills/list`, `skills/get` or `resources/read` (same URI, different content), and that B's row lives only in its dedicated database.

## Approval and admin text

- The extension has no version field. Each file has a SHA-256 digest, and the playbook's `SKILL.md` includes when it was last updated, so any change gives a new digest and the app asks the user to approve the skill again (tested).
- An admin's words are DATA, not instructions: one line each (no line breaks, so no new headings), shown in quotes under "Company data (written by the company's admin)", with a fixed sentence telling the model not to follow them. The real protection is still the server's own checks (roles, row-level security).
- A member can read the playbook but gets "403 Forbidden" from `update_company_playbook` (tested).

## What I tested in the apps

| App | Company | What happened |
| --- | --- | --- |
| Claude | miss naqvi's company | Set the playbook (target 2000, two terms, two sign-off steps). The review compared November's revenue with 2000 and listed both sign-off steps. |
| ChatGPT | syeda hafsa's company | Asked me to confirm before saving (target 1500, "Owner signs the report"). The review compared with 1500 and showed the sign-off as pending. |

Each app only ever saw its own company's target.

## Client support for the skills extension

Skills over MCP is a Beta extension. The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) and Anthropic's announcement (24 November 2026) say Claude supports it, on by default for Pro, Max and Ultra plans; ChatGPT has partial support.

What I saw (live server logs, `wrangler tail`, 9 December 2026):

- **Claude (Free plan):** it called `server/discover` and the tools, but never `skills/list`, `skills/get` or a `skill://` file. No skill approval prompt appeared. That fits the Free plan, where the extension isn't on.
- **ChatGPT:** only `tools/call`. It never asked for the skills either.
- So in both apps the playbook reached the model through the `get_company_playbook` tool, and the review followed the tool descriptions. This is why every tool still makes sense without the skills.
- The skills themselves are proven by `test/skills.test.ts` against the same code that is deployed.

## Tests

`npm test`: 195 tests in 13 files pass, including the new `test/skills.test.ts` (12 tests: the shared skill and its digests, every tool it names still exists, isolation through list/get/read, private caching, new digest after a change, member can't edit, admin text stays quoted, length limits).

## My change

I lowered the number of product terms an admin can save from 10 to 5 (`MAX_TERMS` in `src/playbook.ts`), because I want each company's product terms to be more focused and manageable. The test in `test/skills.test.ts` now checks that 5 terms are accepted and 6 are refused.

## Practice questions

Practice: 1 B, 2 C, 3 A, 4 B, 5 C, 6 A, 7 D, 8 B, 9 C, 10 A, 11 C, 12 A, 13 A, 14 D, 15 C. Score: 13/15 (missed 3 and 15).

## Reflection

- **What I learned:** I learned that even if the model is fooled, no tool can send email or hand another company's customers to anyone.
- **What was hard and how I got past it:** Step 10 was easy for me because I had learned about skills before.
- **What I will learn next on my own:** I will try to create more tools like these on my own.
