# Step 19 notes

Live `/mcp` URL: https://learn-mcp-step-19.busterblocking.workers.dev/mcp

Runs on my second Cloudflare account. No staging Worker this time: the free plan allows 10 Hyperdrive configs, and steps 16 to 18 plus this step's pair use all 10.

## What I built

- **`show_dashboard`**: one tool with ten approved kinds of panel (`src/dashboard.ts`). The model picks the panels and the period, the server fills them, and one widget draws them. The model has no field for a figure, a row, HTML or SQL.
- **A component library** (`widgets/src/components/`): KPI cards, bar chart, table, form and report. The four older screens now use the same parts.
- **Ten intents** mapped to tools, skills and panels in `INTENTS.md`.
- **The `monthly-sales-review` skill** now opens one dashboard and then writes the review.
- **An evaluation of 20 prompts** (`evals/dashboard.json`), recorded in `evals/dashboard-pass.md`.

## Evaluation results

First round, 20 prompts in each app: the right tool and panels in 18 of 20 in Claude and 18 of 20 in ChatGPT. The misses were a monthly review answered with a report (both apps), one chart answered with a dashboard (ChatGPT) and a quarter answered with a single fact first (Claude). I changed the tool descriptions for these; the details are in `evals/dashboard-pass.md`.

Second round, after the fixes: I ran five prompts again. The quarter and the single chart now get the right tool in both apps, and Claude no longer repeats the report. Counting these, it is 19 of 20 in each app. Still open: both apps answer "prepare the monthly sales review" with a report instead of the dashboard.

## Where generative UI helped, and where a fixed screen is better

- **Generative UI helped** when one question needed several views: cities beside categories (D06), a customer's orders beside the best sellers before a call (D07), the best sellers with an order form under them (D08), and a draft, an import and a report together (D09). Both apps picked the right panels for all four, with no screen built for any of them.
- **A fixed screen was better** for one clear job: one chart (D12, D13), a list of orders (D14), an order form (D15) and a full report (D16). When the model could choose freely, it sometimes added screens nobody needed: Claude opened the same report as a dashboard three times.
- **No screen was better** for one fact (D17 to D20): a sentence was enough.
- **Tool descriptions matter most.** In the misses, two tools seemed to offer the same thing, so I made each description say what it is not for.

## Tenant isolation

- The company comes only from the verified token. No panel takes a company or user ID.
- Every panel reads through the same tenant helper and row-level security as the older tools, so a dashboard can't show more than they can.
- The draft and the last import belong to the signed-in user, not to the whole company.
- The order form only shows. Saving goes through `create_order`, with its own permission and rate limit.

## Secrets

`.dev.vars`, `.dev.vars.production` and `.env` are git-ignored. This step has its own sign-in secret and confirmation key.

## Check questions

1. Model sirf panel ka naam bhejta hai, figures server kyun bharta hai? Taake server trusted database se correct figures fetch kare. Is se data accurate aur secure rehta hai, aur model figures invent nahi karta.
2. Agar user sirf aik chart maange, to `get_sales_summary` kyun behtar hai? Simple request ke liye poora dashboard banana unnecessary hai. Is se response fast, simple aur efficient rehta hai.

Practice: 1 C, 2 D, 3 A, 4 B, 5 C, 6 B, 7 D, 8 B, 9 D, 10 C, 11 C, 12 A, 13 D, 14 B, 15 B

Practice questions (ungraded): 12 of 15. To revise: 4, 7, 10.

## Reflection

- **What I learned:** I learned how generative UI works with approved widgets, how the server controls permissions, and how the model and widgets share updated context safely.
- **What was hard, and how I got past it:** Understanding the difference between widget visibility and server-side permissions was difficult. I overcame it by reviewing the scenarios and understanding that security checks must always happen on the server.
- **What I will learn next on my own:** I will learn more about React widgets, Zod validation, generative UI, and how to securely connect dashboard components with backend data.
