# Architecture: the boundaries of the Stockroom server

From step 17 on, coding agents write most changes to this server, and nobody reads every line. So instead of reviewing every line, I keep a few boundaries that every change must stay inside (book lesson [15.10 Architecture is the control](https://agentfactory.panaversity.org/building-ai-workers/code-review/architecture-is-the-control/)). `scripts/check-architecture.sh` checks them on every push in CI (`.github/workflows/step-19-ci.yml`) and fails, naming the rule, file and line, when a change crosses one.

I decided each rule (step 17, 11 December 2026). An agent may propose a change to a rule, but a rule and the code it governs never change in the same commit: first the rule change, reviewed on its own, then the code.

## The shape of the server

```
request ──> src/index.ts ──> tenant (src/tenant.ts) ──> tools ──> forTenant (src/db.ts) ──> Neon
   (token checked, company and user          (company from the token,     (one transaction,
    resolved once per request)                never from tool input)       company set, RLS on)
```

- `src/index.ts` is the composition root: it builds the server per request and registers the tools.
- `src/tenant.ts` owns "which company and user": the tenant context, the envelope for background work, and every key and object name.
- `src/db.ts` owns the database: the only door to Neon.
- `widgets/src/` is browser code (React), built into self-contained HTML in `dist/`.

## The rules

| # | Rule | Why | Checked by |
| --- | --- | --- | --- |
| 1 | In `src/`, only `src/db.ts` imports the database driver (`pg`), writes `BEGIN`, or calls `set_config`. | One door to the database means every query runs in a transaction with the company set, so row-level security always applies. A tool that opened its own connection would skip it. | the script |
| 2 | KV keys and Durable Object names are built only by the helpers in `src/tenant.ts` (`tenantKey`, `userKey`, `tenantObjectName`). Every `idFromName(` uses `tenantObjectName(`, and no file but `src/tenant.ts` writes an `"org:` string by hand. | Every key starts with the company, from the verified token, so one company's data can never land under another company's key. | the script |
| 3 | `BETTER_AUTH_SECRET` is read from `env` only in `src/auth.ts`, and `CONFIRM_STATE_KEY` only in `src/index.ts`. A new secret gets exactly one file too. | Few places to read a secret means few places that could log or leak it. | the script |
| 4 | `widgets/src/` never imports from `src/`, `pg` or `cloudflare:workers`. | A widget runs in the user's browser. Server code, the database driver or secrets must never be bundled into it. | the script |
| 5 | In `src/`, only `src/widgets.ts` imports the widgets, and only as built HTML from `dist/widget-html`. | The server serves widgets as `ui://` resources; it never runs widget code. | the script |
| 6 | No tool input has a company or user ID field (`orgId`, `userId`, `company_id`, ...). The only schemas allowed to name them are the background-message schemas in `src/imports.ts` and `src/reports.ts`, which the server fills from the verified token. | The company and user come only from the token. If the model could pass them, one prompt could reach another company. | the script, and `test/tool-contract.test.ts` over the real `tools/list` |

## What the check cannot catch

The script searches the source text. It can't follow a value through the code, so it misses, for example, a key built in two steps (`const p = "or" + "g:"`), a secret passed on from `src/index.ts` and logged somewhere else, or a dynamic `import()`. The tests and code review cover what text search can't: the cross-tenant suite (`test/tenancy/`) proves isolation by behaviour, the audit test proves no secret reaches a log, and the tool contract test reads the real `tools/list`.
