# Step 18 notes

Live `/mcp` URL (production): https://learn-mcp-step-18.busterblocking.workers.dev/mcp

Staging: https://learn-mcp-step-18-staging.busterblocking.workers.dev/mcp (retired after the release: its two Hyperdrive connections were deleted to make room for steps 19 and 20, so its tools have no data now)

Deployed on my second Cloudflare account. No custom domain (I don't own one), so both use workers.dev addresses.

Project defence video: https://www.loom.com/share/1f439feb2ab54cf6a8d844bea4cd5c29

## What I built

- **Two environments from one config.** `cloudflare.config.ts` has an `ENVIRONMENTS` table; `cf deploy --mode staging` and `--mode production` pick a row. Each has its own Worker, D1, KV, Hyperdrive pair, Neon branch (`step-18-staging` and `step-18`), queues, Workflow, Durable Objects and secrets. Nothing is shared.
- **CI/CD** in `.github/workflows/step-18-ci.yml`: tests on every push; on main, build both environments once, deploy staging, run the cross-tenant suite against staging, then wait for my approval (the `production` environment's required reviewer) and deploy production.
- **Release checklist and practice rollback** in `RELEASE.md`. The rollback took 7 seconds and changed only the code, not the data.
- **Cross-client test plan** in `TEST-PLAN.md`.

## My change (defence): invitations last 3 days, not 7

`INVITATION_DAYS` in `src/company.ts` went from 7 to 3. An invitation lets someone into a company's data, so a forgotten one shouldn't stay open for long. If it expires, an admin sends a new one. Tested on my computer (392 of 392 pass). It came after the last CI release, when staging was already retired, so CI did not release it.

## Evals in CI: built, not run

The workflow has an eval gate (`scripts/evals.ts` fails the job below a 90 percent pass rate), but I have no Claude API credit, so it has never run. It stays off until the repository variable `EVALS_ENABLED` is `true`, and every release without it shows a warning. Until then the manual pass in `TEST-PLAN.md` replaces it, as in step 17.

## Tenant isolation

- The cross-tenant suite passed against the `step-18-staging` branch (32 of 32), and CI runs it there before every production release.
- Staging and production share no database, KV, queue, secret or sign-in: a company on staging does not exist in production.

## Secrets

Local values are in `.dev.vars` (dev), `.dev.vars.staging` and `.dev.vars.production` (the deployed signing secrets), all git-ignored. CI's secrets are in the GitHub environments `staging` and `production`. `EVAL_MCP_TOKEN` lasts one hour, so I refresh it just before a release.

## Check questions

1. Staging aur production ka database alag kyun? Taake testing ke waqt real customer data affect na ho. Staging mein changes safely test hote hain, jabke production ka actual business data protected rehta hai.
2. Migration mein column delete karna kyun khatarnak hai? Rollback purana code restore kar sakta hai, lekin deleted column ka data automatically wapas nahi aata. Isliye important data permanently lose ho sakta hai.

Practice questions (ungraded): 10 of 15 on the first try. To revise: 4, 8, 10, 12, 15.

## Reflection

- **What I learned:** Maine seekha ke CI/CD, rollback, smoke tests aur gradual deployment reliable releases ke liye bohat important hain.
- **What was hard, and how I got past it:** Mushkil deployment, staging aur production ke differences samajhna tha. Maine seekha ke proper pipeline aur separate environments se release mistakes avoid hoti hain.
- **What I will learn next on my own:** Main Cloudflare deployments, Worker secrets, database migrations aur automated cross-client evals ko practically implement karna seekhungi.
