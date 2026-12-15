# Changelog

## After 0.18.0, 2026-12-13

- Company invitations expire after 3 days instead of 7 (`INVITATION_DAYS` in `src/company.ts`).

## 0.18.0, 2026-12-11

- Two environments from one `cloudflare.config.ts` (`--mode staging` and `--mode production`), each with its own D1, KV, Hyperdrive pair (Neon branches `step-18-staging` and `step-18`), queues, Workflow and Durable Objects.
- Queue and Workflow names start with the environment's Worker name; the queue consumers recognise a queue by its ending.
- CI/CD (`.github/workflows/step-18-ci.yml`): tests on every push; on main, build both environments once, deploy staging, run the cross-tenant suite against staging, then deploy production after a manual approval. The eval gate is built but off until `EVALS_ENABLED` is `true` (it needs Claude API credit).
- `scripts/evals.ts` fails below `EVAL_MIN_PASS_RATE` (default 0.9), so a drop blocks the release.
- No schema change.
