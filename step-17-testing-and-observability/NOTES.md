Live MCP URL: https://learn-mcp-step-17.busterblocking.workers.dev/mcp

# Step 17: Testing and observability

Deployed on my second Cloudflare account (like step 16). The Neon branch is `step-17`, made from `step-16`.

## What I built

- Three new test files: `test/tool-contract.test.ts` (tool names, descriptions, annotations and schemas), `test/eval-cases.test.ts` (checks the 30 eval cases against the real tool list) and `test/observability.test.ts` (log fields and error labels). The step 16 tests still pass, so the suite is 340 old tests plus the new ones.
- 30 eval cases in `evals/cases.json`, a manual-pass table in `evals/manual-pass.md`, and `npm run evals` (`scripts/evals.ts`) for the Claude API MCP connector. I have no API credits, so I could not run it. A full manual pass in Claude and ChatGPT replaces it, as the checklist allows.
- Logs and traces: every tool call writes one audit line with `tool`, `outcome`, `errorType`, `ms` and a `traceId`, and runs inside a span (`mcp.tool ...`, `db.transaction`, queue and workflow spans). `OBSERVABILITY.md` says how to follow a client's report from the log line to the trace.
- `ARCHITECTURE.md` with 6 rules, `scripts/check-architecture.sh`, and a CI workflow (`.github/workflows/step-17-ci.yml`) that runs the check, the typecheck and the tests.

## The architecture check failing

I added `import { Client } from "pg";` to `src/sales-queries.ts` on purpose. The check printed:

```text
RULE 1: src/sales-queries.ts:1: imports the database driver (only src/db.ts may)
Architecture check FAILED: 1 crossing(s). See ARCHITECTURE.md for each rule.
```

I removed the line again, and the check passes.

## Manual pass (30 prompts in each client)

I read the tool names from the server's own audit log lines, not from the chat.

| | Tool right (first pass) | Tool right (final) |
| --- | --- | --- |
| Claude | 27 / 30 | 28 / 30 |
| ChatGPT | 27 / 30 | 28 / 30 |

- E17 ("That draft looks right. Place it."): both clients called `view_draft` instead of `submit_draft`. I changed the `submit_draft` description, and after that both called `submit_draft`.
- E02 and E03 (top products, biggest customers): both clients chose `answer_business_question` instead of `get_sales_summary`, so no chart appeared. I changed the description twice and redeployed, and it still failed. The two tools overlap, so a description alone did not fix it. Details in `evals/manual-pass.md`.
- E05: ChatGPT called `get_order` about 50 times after one `list_orders`. The answer was right, but it was slow and expensive.

## What the logs and traces showed

- A tool call's log line and its trace share one `traceId` (`logs.png`, `traces.png`). The trace shows the sign-in check in D1 taking about 700 ms and the Neon transaction about 1.1 s. `metrics.png` shows the request counts.
- Gap I found and wrote in `OBSERVABILITY.md`: input that the schema refuses never reaches my code, so it leaves no audit line.
- Gap fixed: a "Confirmation needed" reply was logged as a failure. It now has its own label, `confirmation_required`.

## CI

The first CI runs failed, and both failures were in the CI setup, not in the server. First, the Postgres container made the owner a superuser, so the "no TRUNCATE" security test failed (a superuser can always TRUNCATE). I made CI use a plain owner like Neon's. Then pgvector could not be installed by that owner, so I install it as the admin first. The next run was green: architecture check passed (6 rules), 26 test files and 392 tests passed (`ci.png`).

## Screenshots

`chatgpt.png`, `claude.png` and the numbered ones next to them (`chatgpt-02.png` and so on) are the 30-prompt passes. `logs.png`, `traces.png` and `metrics.png` are from the Cloudflare dashboard.

## Reflection

1. What I learned: Maine seekha ke MCP tools ki clear descriptions, correct tool selection aur real-model evals bohat important hain. Sirf code aur unit tests pass hona enough nahi; model ka actual behaviour bhi test karna zaroori hai.
2. What was hard, and how I got past it: Mushkil yeh thi ke model kabhi similar tools mein se ghalat tool choose karta tha. Maine samjha ke sirf tool description change karna enough nahi, realistic prompts se testing bhi zaroori hai.
3. What I will learn next on my own: Main seekhungi ke overlapping tools ko kaise merge karte hain aur evals ko CI pipeline mein kaise run karte hain, taake tool selection reliable rahe.
