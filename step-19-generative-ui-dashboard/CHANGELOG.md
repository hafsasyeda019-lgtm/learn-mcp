# Changelog

## 0.19.0, 2026-12-12

- New tool `show_dashboard` (`src/dashboard.ts`): the model picks 1 to 6 panels from ten fixed kinds, the server fills them from the caller's company. New `dashboard` widget.
- Widgets rebuilt from one component library (`widgets/src/components/`): KPI cards, bar chart, table, form, report. The four earlier screens use it too.
- `get_sales_summary` also groups by category and city. `answer_business_question` keeps five questions and loses the five that belong on a chart, so the two no longer overlap (evals E02 and E03).
- The `monthly-sales-review` skill uses one dashboard instead of several separate screens.
- Evaluation set of 20 prompts (`evals/dashboard.json`), run by hand (`evals/dashboard-pass.md`) or with `npm run evals -- --set dashboard`.
- After the first evaluation round: clearer "not for this" lines in the descriptions of `show_dashboard`, `get_sales_summary`, `answer_business_question` and `generate_sales_report`; an empty company is no longer told that "every customer ordered"; a month chart says when no target is set.
- Production only: no staging Worker for this step. CI runs the tests, not the deploy.
- No schema change.

## 0.18.0, 2026-12-11

- Two environments from one `cloudflare.config.ts` (`--mode staging` and `--mode production`), each with its own D1, KV, Hyperdrive pair (Neon branches `step-18-staging` and `step-18`), queues, Workflow and Durable Objects.
- Queue and Workflow names start with the environment's Worker name; the queue consumers recognise a queue by its ending.
- CI/CD (`.github/workflows/step-18-ci.yml`): tests on every push; on main, build both environments once, deploy staging, run the cross-tenant suite against staging, then deploy production after a manual approval. The eval gate is built but off until `EVALS_ENABLED` is `true` (it needs Claude API credit).
- `scripts/evals.ts` fails below `EVAL_MIN_PASS_RATE` (default 0.9), so a drop blocks the release.
- No schema change.
