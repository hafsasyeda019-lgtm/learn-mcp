# Step 18 notes

Live `/mcp` URL (production): https://learn-mcp-step-18.busterblocking.workers.dev/mcp

Staging: https://learn-mcp-step-18-staging.busterblocking.workers.dev/mcp

Deployed on my second Cloudflare account. No custom domain (I don't own one), so both use workers.dev addresses.

Project defence video: (link to add)

## What I built

- **Two environments from one config.** `cloudflare.config.ts` has an `ENVIRONMENTS` table; `cf deploy --mode staging` and `--mode production` pick a row. Each has its own Worker, D1, KV, Hyperdrive pair, Neon branch (`step-18-staging` and `step-18`), queues, Workflow, Durable Objects and secrets. Nothing is shared.
- **CI/CD** in `.github/workflows/step-18-ci.yml`: tests on every push; on main, build both environments once, deploy staging, run the cross-tenant suite and the evals against staging, then wait for my approval (the `production` environment's required reviewer) and deploy production.
- **Release checklist and practice rollback** in `RELEASE.md`. The rollback took 7 seconds and changed only the code, not the data.
- **Cross-client test plan** in `TEST-PLAN.md`.

## Tenant isolation

- The cross-tenant suite passed against the `step-18-staging` branch (32 of 32), and CI runs it there before every production release.
- Staging and production share no database, KV, queue, secret or sign-in: a company on staging does not exist in production.

## Secrets

Local values are in `.dev.vars` (dev), `.dev.vars.staging` and `.dev.vars.production` (the deployed signing secrets), all git-ignored. CI's secrets are in the GitHub environments `staging` and `production`. `EVAL_MCP_TOKEN` lasts one hour, so I refresh it just before a release.

## Reflection

<!-- Three lines in my own words, written by me: -->
- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
