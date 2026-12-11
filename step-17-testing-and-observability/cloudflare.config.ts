// The Worker's configuration for the Cloudflare CLI (cf), typed TypeScript in
// place of the old wrangler.jsonc. Converted with `cf migrate` in step 12;
// step 12 added the two queues at the bottom, step 13 the Workflow, step 15
// the events queues, the CompanyEvents Durable Object and an hourly sweep.
import { bindings, defineConfig, exports, triggers } from "cf/config";
// Step 12: the order-import queue and its dead-letter queue, named in
// src/queue-names.ts (the consumer checks which one a batch came from).
import { EVENTS_DLQ, EVENTS_QUEUE, IMPORT_DLQ, IMPORT_QUEUE } from "./src/queue-names.ts";
import type { ImportMessage } from "./src/imports.ts";
import type { EventMessage } from "./src/events.ts";
// Step 13: the sales report Workflow, named in src/workflow-names.ts.
import { SALES_REPORT_CLASS, SALES_REPORT_WORKFLOW } from "./src/workflow-names.ts";
// The Worker itself, imported as a definition (not run): cf reads its
// exports, which types env, ctx.exports and the Durable Object stubs.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		// Each step deploys as its own Worker, so earlier steps stay live while graded.
		name: "learn-mcp-step-17",
		// Today's date in UTC. No nodejs_compat flag: Node.js compatibility is
		// on by default for compatibility dates from 2026-08-04.
		compatibilityDate: "2026-12-11",
		entrypoint,
		// Step 17: Workers Logs (every console line, as searchable JSON) and
		// traces (every request's spans, ours from src/telemetry.ts included),
		// both stored by Cloudflare and kept for a few days on the free plan.
		// Every request is logged and traced: fine at this traffic. A busy
		// server would lower headSamplingRate to keep within the free limits.
		observability: {
			enabled: true,
			logs: { enabled: true, headSamplingRate: 1 },
			traces: { enabled: true, headSamplingRate: 1 },
		},
		env: {
			// The public address of this Worker. Better Auth uses it as the token
			// issuer and the MCP resource. Locally, .dev.vars overrides it with
			// http://localhost:8787. Not a secret.
			// Better Auth's signing secret. Never in this file: locally it comes
			// from .dev.vars, deployed from `cf workers secrets update`.
			BETTER_AUTH_SECRET: bindings.secret(),
			// Step 16: the HMAC key that seals confirmations (src/confirm.ts).
			// At least 32 bytes. Locally from .dev.vars, deployed from
			// `cf workers secrets update CONFIRM_STATE_KEY`. Rotating it only
			// cancels confirmations still waiting (they last five minutes).
			CONFIRM_STATE_KEY: bindings.secret(),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-17.busterblocking.workers.dev"),
			// D1 holds sign-in data only: users, sessions, companies, members and
			// the OAuth clients and tokens. Business data lives in Neon.
			// The id is from `cf d1 create --name learn-mcp-step-17-auth`. Its
			// migrations are in ./migrations (npm run db:migrate:local / :remote).
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-17-auth",
				id: "f1b0ffc0-b78b-4770-b2c4-e4104d7f860c",
			}),
			// Neon through Hyperdrive, as the connector role stockroom_app
			// (NOBYPASSRLS), with query caching OFF: a cache keys on the SQL text
			// only, not on the company set by set_config, so it could hand one
			// company another's rows. Step 07: TWO configs, picked by the tenant
			// router (src/db.ts):
			//   HYPERDRIVE             the shared database (neondb on the step-17
			//                          branch): shared tables + row-level security
			//   HYPERDRIVE_ENTERPRISE  the enterprise tier's dedicated database
			//                          (stockroom_enterprise on the step-17 branch)
			// The ids come from `npm run hyperdrive:create`. They hold no password.
			// Locally, the connection strings come from the git-ignored .env file
			// (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>).
			HYPERDRIVE: bindings.hyperdrive({
				id: "d691aeca879740d29300e5829a6f04b0",
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "90c280b80e0f4ba7ac4545c31eb8b4f1",
			}),
			// Step 07: a small cache for per-company settings. Every key starts with
			// org:<orgId>: (tenantKey in src/tenant.ts), so companies never share one.
			// The id is from `cf kv namespaces create --title learn-mcp-step-17-cache`.
			// Step 16: a limit on every /mcp call, per user in a company
			// (key org:<orgId>:user:<userId>). The namespace is any number of
			// our choosing, unique in this account.
			CALL_LIMIT: bindings.rateLimit({ namespace: "1017", simple: { limit: 120, period: 60 } }),
			CACHE: bindings.kv({
				id: "50d6aa7b8d2a415fb363d59438822f02",
			}),
			// Step 11: UserState, one Durable Object per signed-in user in a company
			// (src/user-state.ts), holding the draft order and the write rate limit.
			// Each object is named org:<orgId>:user:<userId> from the verified token.
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-17",
				exportName: "UserState",
			}),
			// Step 08: Workers AI, for embeddings (@cf/baai/bge-m3). Tests switch to
			// the test embedder instead (vitest.config.ts).
			AI: bindings.ai({}),
			// Step 12: the PRODUCER side of the import queue. bulk_import_orders
			// sends one message per 50 CSV rows here.
			ORDER_IMPORTS: bindings.queue<ImportMessage>({ name: IMPORT_QUEUE }),
			// Step 15: CompanyEvents, ONE Durable Object per company
			// (src/company-events.ts), named org:<orgId>: the company's webhook
			// subscriptions and which events each has received.
			COMPANY_EVENTS: bindings.durableObject({
				worker: "learn-mcp-step-17",
				exportName: "CompanyEvents",
			}),
			// Step 15: the PRODUCER side of the events queue. After an order's
			// transaction commits, its event IDs are sent here (the outbox).
			EVENTS: bindings.queue<EventMessage>({ name: EVENTS_QUEUE }),
			// Step 13: the binding the tools use to START a report run
			// (SALES_REPORT.create), look one up (get) and send it the approval
			// event (instance.sendEvent). It points at the Workflow this same
			// Worker exports below.
			SALES_REPORT: bindings.workflow({
				name: SALES_REPORT_WORKFLOW,
				worker: "learn-mcp-step-17",
				exportName: SALES_REPORT_CLASS,
			}),
		},
		exports: {
			// Step 11: the Durable Object class, with SQLite-backed storage (the
			// kind the free plan offers). Replaces wrangler's `migrations` list.
			UserState: exports.durableObject({
				storage: "sqlite",
			}),
			// Step 15: the company's event subscriptions, SQLite-backed like UserState.
			CompanyEvents: exports.durableObject({
				storage: "sqlite",
			}),
			// Step 13: the Workflow class (src/report-workflow.ts). Cloudflare runs
			// each report as an instance of it, saving every finished step.
			[SALES_REPORT_CLASS]: exports.workflow({
				name: SALES_REPORT_WORKFLOW,
				// No defaultRetention: the plan's default applies (the free plan keeps
				// finished runs for a few days). "30 days" was rejected at deploy. The
				// reports row in Neon keeps each run's outcome for good anyway.
			}),
		},
		triggers: [
			// Step 12: the CONSUMER side. The same Worker's queue() handler
			// (src/index.ts) receives the messages in batches.
			triggers.queue({
				name: IMPORT_QUEUE,
				// Up to 10 messages (500 rows) per call. Each message is written in
				// its own transaction, so one bad message never undoes the others.
				maxBatchSize: 10,
				// A small import shouldn't wait long for a full batch: deliver
				// whatever has arrived after 5 seconds.
				maxBatchTimeout: 5,
				// A message whose write fails (Neon asleep, a dropped connection) is
				// tried again up to 3 times, 30 seconds apart...
				maxRetries: 3,
				retryDelay: 30,
				// ...then moved to the dead-letter queue instead of being lost.
				deadLetterQueue: IMPORT_DLQ,
			}),
			// The dead-letter queue's own consumer marks each stuck message's rows
			// as failed, with a reason, so the import still finishes. Without a
			// consumer, a dead-letter queue keeps messages for a while, then
			// deletes them, and the import would wait forever.
			triggers.queue({
				name: IMPORT_DLQ,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 5,
				retryDelay: 60,
			}),
			// Step 15: the events queue's consumer (src/event-delivery.ts) POSTs
			// each event to the company's webhooks. A webhook that fails is
			// tried again (3 times, a minute apart), then the event goes to the
			// dead-letter queue, whose consumer gives up on it with a log line.
			triggers.queue({
				name: EVENTS_QUEUE,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 60,
				deadLetterQueue: EVENTS_DLQ,
			}),
			triggers.queue({
				name: EVENTS_DLQ,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 60,
			}),
			// Step 15: the outbox sweep, at minute 0 of every hour: events saved
			// with their order but never queued are queued again. Hourly, so it
			// doesn't keep Neon awake (and use up its free compute hours).
			triggers.scheduled({ schedule: "0 * * * *" }),
		],
	},
});
