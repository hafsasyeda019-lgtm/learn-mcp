# Release checklist (step 18)

Two Workers on the second Cloudflare account, built from one `cloudflare.config.ts`:

| Environment | Worker | `/mcp` | D1 | Neon branch |
| --- | --- | --- | --- | --- |
| staging | `learn-mcp-step-18-staging` | https://learn-mcp-step-18-staging.busterblocking.workers.dev/mcp | `learn-mcp-step-18-staging-auth` | `step-18-staging` |
| production | `learn-mcp-step-18` | https://learn-mcp-step-18.busterblocking.workers.dev/mcp | `learn-mcp-step-18-auth` | `step-18` |

Nothing is shared between them: each has its own D1, KV, Hyperdrive pair, queues, Workflow, Durable Objects and secrets.

## 1. Before the release

- [ ] **Version.** Bump `version` in `package.json` and `SERVER_INFO.version` in `src/index.ts` (semver: patch for a fix, minor for a new tool, major when a tool's input changes in a way that breaks old prompts).
- [ ] **Changelog.** Add a dated entry at the top of `CHANGELOG.md`: what changed, which tools, any migration.
- [ ] **Migrations only add.** A new column or table, never a drop or rename in the same release, so the old version still runs on the new schema (and a rollback stays safe).
- [ ] **CI is green** on the push (`step-18 CI/CD` in the Actions tab): tests, typecheck, architecture check.
- [ ] **Staging passed**: the workflow deployed staging, the cross-tenant suite passed against `step-18-staging`, and the evals passed the gate (90 percent). The evals run only with the repository variable `EVALS_ENABLED` set to `true`, which needs Claude API credit and a fresh `EVAL_MCP_TOKEN` secret (it expires). Without them, do the manual pass in `TEST-PLAN.md` before approving production.
- [ ] **Manual pass on staging** for anything that changed a widget (TEST-PLAN.md, just those rows).

## 2. The release

- [ ] Approve the `deploy-production` job in the Actions tab (it waits for me), or by hand: `npm run deploy:production`.
- [ ] Write down the new **version ID** it prints, and the one before it (`npx cf workers versions list --worker learn-mcp-step-18`).

### Gradual rollout (for a risky change)

Upload the new version without sending it traffic, then split traffic between the old and new versions:

```
npx cf workers versions create --mode production --message "v0.19.0: ..."
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<new>","percentage":10},{"version_id":"<old>","percentage":90}]'
```

Watch for 15 minutes (section 3), then 50/50, then 100 percent new. Caveats for this server: a Durable Object runs only one version at a time, and a sign-in started on one version may finish on the other, so keep each step short and test sign-in during the split.

## 3. What to watch after each release (first 15 minutes, then the next day)

Cloudflare dashboard, second account, `learn-mcp-step-18`, **Observability** and **Metrics** (OBSERVABILITY.md has the saved queries):

- [ ] **Error rate** of `/mcp` requests: no rise compared with the version before.
- [ ] **Tool errors** in the audit log lines (`outcome` not `ok`), grouped by tool: a new tool or a changed one at the top means trouble.
- [ ] **Latency** (p95 of the `tools/call` span): no jump, especially for the database tools (Hyperdrive and Neon).
- [ ] **Cross-tenant refusals and 401/403s**: a sudden rise means sign-in or the tenant check broke.
- [ ] **Queues and Workflow**: the import and events dead-letter queues stay empty; report runs finish.
- [ ] Reconnect the connector in Claude and ChatGPT (they cache the tool list) and run TEST-PLAN.md sections 0 and 1.

## 4. Rollback (one step)

If any check in section 3 fails, send all traffic back to the previous version:

```
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<previous>","percentage":100}]'
```

Then confirm with `npx cf workers deployments list --worker learn-mcp-step-18` (the previous version at 100 percent) and a call to `/mcp` from Claude. A rollback changes the code only: D1, KV, Neon and the secrets stay as they are, which is why migrations must only add. Fix forward on staging, then release again.

## Practice rollback log

| Date | From version | To version | How long | Checked with |
| --- | --- | --- | --- | --- |
| 2026-12-11 | 2 (`94380078`, redeploy of 0.18.0) | 1 (`5cd62605`) | 7 seconds for the command | `cf workers deployments list` showed version 1 at 100 percent; `/mcp` answered 401 (up, asking for sign-in) |
| 2026-12-11 | 1 (`5cd62605`) | 2 (`94380078`), rolled forward | a few seconds | `deployments list` showed version 2 at 100 percent; `/mcp` answered 401 |
