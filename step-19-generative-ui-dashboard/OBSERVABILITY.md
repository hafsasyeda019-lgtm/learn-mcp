# Observability: where to look when something breaks

The server writes three kinds of signal, all kept by Cloudflare (no extra service): **logs** (what happened), **traces** (where the time went) and **metrics** (how much, how often). They are switched on in `cloudflare.config.ts` (`observability.logs` and `observability.traces`), and the free plan keeps them for a few days, so look soon after a report.

Open them in the Cloudflare dashboard (the second account): **Workers & Pages**, then **learn-mcp-step-19**, then the **Observability** tab (logs and traces) or **Metrics**.

## Logs

Every tool call writes exactly one JSON line (`src/audit.ts`, wired once in `src/index.ts`):

```json
{"audit":true,"at":"2026-12-11T14:30:00.000Z","org":"<company id>","user":"<user id>","client":"<app>","tool":"get_order","outcome":"error","ms":412,"requestId":"<uuid>","errorType":"not_found","traceId":"<32 hex>"}
```

| Field | Meaning |
| --- | --- |
| `outcome` | `ok`, `error` (the tool returned an error), `input_required` (it asked the user to confirm) or `threw` (a bug) |
| `errorType` | only on failures, a fixed label you can count: `confirmation_required` (the first half of a confirmed write, not a failure), `not_confirmed`, `invalid_input`, `forbidden`, `not_found`, `rate_limited`, `conflict`, `unavailable`, `tool_error`, `exception` (`src/telemetry.ts`) |
| `ms` | how long the call took |
| `requestId` | ties this line to the other lines of the same request, and to the background work it started (queue messages and Workflow runs carry it) |
| `traceId` | opens the trace of this call |

**A known gap.** Arguments that break a tool's input schema (a wrong type, a missing field, `order_ref: "SO-42x"`) are refused by the MCP SDK *before* the tool runs, so they leave no tool-call line, only the request line (`method: tools/call`). `invalid_input` counts only the checks the tools make themselves. If the model keeps sending bad arguments, you see it in the eval and manual pass, not in this count. `test/observability.test.ts` pins this, so an SDK change that closes the gap shows up as a failing test.

Step 19: `show_dashboard` writes one more line, so the evaluation can see which screen the model chose. It holds panel kinds only, never the heading, the customer filter or a figure:

```json
{"dashboard":true,"org":"<company id>","requestId":"<uuid>","panels":["kpi","chart"]}
```

Never in a log: the tool's arguments, its result, customer names or emails, tokens or secrets. The tests check this (`test/observability.test.ts`, `test/audit-and-secrets.test.ts`).

Useful searches in the logs view (filter on the JSON fields):
- one user's calls: `user = <user id>`
- what is failing: `outcome = error`, grouped by `tool` and `errorType`
- one request end to end, background work included: `requestId = <id>`
- a bug: `outcome = threw`

Background work logs its own lines with the same `org`, `user` and `requestId`: `import.message` and `import.retry` (order imports), `report.finish` (sales reports), and the event delivery lines (`actor` is the service identity).

## Traces

Cloudflare traces every request on its own: the `fetch` handler, D1 queries, KV reads, queue sends, and calls to other services. The server adds its own spans (`src/telemetry.ts`) so a trace reads like the work:

| Span | Around | Attributes |
| --- | --- | --- |
| `mcp.tool <name>` | one tool call | `mcp.tool`, `mcp.outcome`, `error.type`, company, user, request id |
| `db.transaction` | one `forTenant` transaction on Neon | `db.system`, `stockroom.tier`, company |
| `queue.send` | a batch sent to the import or events queue | destination, message count |
| `workflow.create` | a sales report run started | report kind |
| `queue.consume import` | one import message handled by the consumer | queue, attempts, company, request id |

Background work runs in a new invocation with its own trace, and Workers does not carry trace context across a queue by itself. So the tool puts its span's ids in the message's tenant envelope (`trace`), and the consumer's span (and the Workflow run) **links** back to it. In a trace, open the link to jump from the import's consumer to the tool call that queued it.

## Metrics

**Metrics** on the Worker shows requests, errors, CPU time and wall time over time. Use it to see when something started (a spike in errors after a deploy), then go to the logs for that window.

## When a client reports a problem

1. Ask what they asked for and roughly when. Find the call in the logs by `user` and time, or by `tool`.
2. Look at `outcome` and `errorType`. `forbidden`: their role or scopes. `invalid_input`: the model sent bad arguments, so check the tool's description (and run its eval case). `unavailable`: Neon or a binding was down; check the trace.
3. Open the trace from `traceId`. If `db.transaction` is most of the time, the wait is for Neon (a sleeping branch, or the connection through Hyperdrive), not the query.
4. For background work, search by `requestId`, or follow the link from the consumer's or Workflow's trace.
5. If the model chose the wrong tool, that's not a log problem: add the prompt to `evals/cases.json` and run the evals.
