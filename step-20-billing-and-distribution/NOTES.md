# Step 20 notes

Live `/mcp` URL: https://learn-mcp-step-20.busterblocking.workers.dev/mcp

Runs on my second Cloudflare account. No staging Worker: the free plan allows 10 Hyperdrive configs, and steps 16 to 20 use all 10.

## What I built

- **Three plans** (`src/plans.ts`): Free, Pro and Team, with monthly limits on tool calls, sales reports and bulk imports.
- **A check on every tool call** (`planGuard` in `src/billing.ts`), wired once, so a new tool can't skip it. If the plan or the counter can't be read, nothing runs.
- **A usage counter per company** (`src/usage-meter.ts`), a Durable Object named from the company ID. A report or import is counted when it starts, after any confirmation, and given back if it couldn't start.
- **Stripe in test mode.** The server makes the checkout session for an admin and records it against the company. Only Stripe's signed webhook changes the plan.
- **`get_my_plan`** with a small screen, and **`upgrade_plan`**, which opens Stripe's page through a URL-mode elicitation, or gives a plain link in apps without it.
- **A cost question** before a year-end report: it says how much of the month's report limit it uses.
- **`DISTRIBUTION.md`**: the checklists, draft policies, test account plan and what is still missing.

## Billing attack tests (`test/billing.test.ts`)

| Attack | Result |
| --- | --- |
| A member who isn't an admin tries to upgrade, by tool or by link | Refused, and Stripe is never called |
| A session made for company A, with company B in its metadata | Only A's plan changes |
| A forged, changed or old webhook | Refused (400) |
| The same event twice | Applied once |
| An older event after a newer one | Ignored |
| Twenty calls at once with five left | Five run, fifteen are refused |
| A plan cancelled while an import is queued | Stops before writing a row |
| A plan cancelled while a year-end report is running | Stops at its next step |

## Live test (12 December 2026, UTC)

| What I did | What happened | Screenshot |
| --- | --- | --- |
| Asked Claude for 11 monthly reports on Free | 10 ran, the 11th was refused: plan limit reached | `claude.png` |
| Asked ChatGPT for one more | Refused, because the limit belongs to the company | `chatgpt.png` |
| Paid for Pro on Stripe's test page | Stripe's webhook moved the company to Pro | `claude-01.png`, `chatgpt-01.png` |
| Asked for a year-end report | It said what it would use and waited for "REPORT" | `claude-02.png` |

Claude showed the plain checkout link, the fallback for apps without URL-mode elicitation. The elicitation itself is covered by the tests.

**Known gap:** the hourly timer isn't set on this Worker, because the free plan allows 5 per account and all 5 are used. It only retries event notifications that failed to send.

## Decisions worth knowing

- **Pro to Team** makes a new Stripe subscription, so the server cancels the old one. Otherwise the company would pay twice. The old one's "cancelled" event doesn't undo Team. If that cancel call fails, the log line `billing.cancel_old_failed` names the subscription to cancel by hand.
- **The plan is cached for a minute** for the check on every call. Anything that costs more (a report, an import, background work) reads the database instead.
- **After a cancellation, an ordinary report may still finish**, because Free includes reports too. It stops only if this month's count is already over Free's limit.
- **ChatGPT's directory doesn't allow plans or upgrade links**, so `SHOW_BILLING=off` hides both and keeps the limits.

## Tenant isolation

- The plan, the counter, the checkout sessions and the Stripe events all belong to one company, and row-level security covers the four new tables.
- The webhook has no signed-in user. It may read one row, the one for that session or customer ID, and then works as that company only.

## Secrets

The Stripe keys are in `.dev.vars` and `.dev.vars.production`, both git-ignored. `npm run stripe:setup` refuses a live key.

## Check questions

1. Why doesn't the "Payment received" page change the plan? The redirect only shows confirmation. The server changes the plan after verifying Stripe's webhook.
2. Why can't two people both take the last report? The Durable Object processes requests one at a time. The first user gets the last slot and the second is rejected, preventing overuse.

## Practice questions

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 A, 7 C, 8 D, 9 D, 10 A, 11 D, 12 B, 13 B, 14 C, 15 A

Practice questions (ungraded): 12 of 15. To revise: 11, 13, 15.

## Reflection

- **What I learned:** Server-side usage checks prevent users from bypassing company limits. Stripe webhooks and event IDs prevent duplicate processing and keep subscription data updated. Stripe Checkout protects sensitive card details by keeping them outside the chat.
- **What was hard, and how I got past it:** Understanding Stripe webhooks and preventing duplicate events was difficult. I reviewed the concepts and understood how event IDs help avoid processing the same event twice.
- **What I will learn next on my own:** I will learn more about Stripe subscriptions, payment security, webhook testing and server-side usage limits.
