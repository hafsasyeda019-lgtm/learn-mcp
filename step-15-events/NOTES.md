# Step 15 notes: Events

Live `/mcp` URL: https://learn-mcp-step-15.hafsasyeda019.workers.dev/mcp

## Setup

- Copied step 14 (already on the `cf` CLI). New names: Worker `learn-mcp-step-15`, queues `learn-mcp-step-15-order-imports` and `-dlq`, the new `learn-mcp-step-15-events` and `-dlq`, Workflow `learn-mcp-step-15-sales-report`, server version 0.15.0.
- New Neon migration `014_events.sql`: the `event_outbox` table, with row-level security forced like every business table. The app role may only add events and set `published_at`. It can't change or delete an event.
- New resources: D1 `learn-mcp-step-15-auth`, KV `learn-mcp-step-15-cache`, the four queues, Neon branch `step-15` (from `step-14`, in `stockroom-14-21`), Hyperdrive `learn-mcp-step-15` and `-enterprise`. To stay under the free plan's 10 D1 databases and 10 Hyperdrive configs, I deleted step 05's D1 database and step 10's two Hyperdrive configs (their code is safe under their `step-NN-done` tags, but those live servers no longer work).

## What I built

Two events:

| Event | When | Payload |
| --- | --- | --- |
| `order.created` | `create_order`, the order form or `submit_draft` saves an order | `order_ref`, `order_date`, `customer` (name only), `total` |
| `sales.threshold_reached` | this month's sales reach the company's monthly revenue target (the playbook's `monthly_revenue_target`, set by an admin with `update_company_playbook`) | `month`, `total`, `threshold` |

No phone, email, address or notes in an event. A client that wants more calls `get_order`, which applies all the usual checks.

### The transactional outbox

`create_order` writes the order **and** its event into `event_outbox` in **one transaction**. Then, after the commit, it sends the event ID to the events queue.

- The order rolls back: its event rolls back too, so a failed order is never announced.
- The queue send fails after the commit: the event is still in the outbox with `published_at` empty. The hourly sweep (a cron trigger, `scheduled()`) queues it again, so it is never lost.
- The tool never waits for a webhook: the queue consumer does the sending.

Imports announce only `sales.threshold_reached`, not one `order.created` per row (a 500-row file would send 500 events).

### Only once

- `sales.threshold_reached` has a `dedupe_key` (`month:target`) with a unique index, so it is saved once per company, month and target, even when two orders commit at the same moment.
- Every event has a unique `eventId`. The receiver ignores an ID it has seen. On our side, `CompanyEvents` remembers which subscription already got which event, so a repeated queue message, or the sweep, never sends it twice.

### Delivery: poll, push, webhook

| Mode | This server | Why |
| --- | --- | --- |
| Poll (`events/poll`) | Yes | Reads the outbox from the client's cursor. A new poller starts "from now". |
| Webhook (`events/subscribe`, `events/unsubscribe`) | Yes | The queue POSTs each event, signed with HMAC-SHA256 using the client's `whsec_` secret (`webhook-id`, `webhook-timestamp`, `webhook-signature` headers). |
| Push (`events/stream`) | No | It keeps one HTTP response open while the client listens. This server is stateless (`createMcpHandler`) and answers each request on its own. `events/list` lists only `poll` and `webhook`, so a client never tries push. |
| Fallback: `list_recent_events` tool | Yes | For clients without the extension. |

Webhook safety (checked when subscribing **and** before every delivery): https only, the standard port, no user:password, the host not a local name, every address it resolves to public (no 10.x, 127.x, 169.254.x, fc00::, and so on), and redirects never followed. Before the first delivery, the endpoint must echo a random challenge (the spec's verification handshake). Before each delivery, the subscriber's membership is re-checked: a removed member's subscription is dropped.

### Where subscriptions live: the trade-off

I chose **one Durable Object per company** (`CompanyEvents`, named `org:<orgId>`), not each user's `UserState`.

- *Per user (UserState):* simple, and each object holds only one person's data. But `sales.threshold_reached` is company-wide. To deliver it, the server would have to find every subscribed user, and there is no way to list Durable Objects.
- *Per company (CompanyEvents):* one place answers "who in this company wants `order.created`?". The cost: one object holds every member's subscriptions, so each subscription records its user, only that user can change or remove it, and there are caps (25 per company, 6 per person).

Either way, the object's name comes only from the verified company, never from tool input, so one company's object can never hold another's subscriptions.

### An event-driven flow (events → tasks and widgets)

1. A manager's dashboard (or ChatGPT, by webhook) receives `sales.threshold_reached` `{ month: "2026-12", total: 512340, threshold: 500000 }`.
2. The model treats it as data and suggests: "December reached its target. Want the month's report?"
3. On yes, it calls `generate_sales_report` for 2026-12 to 2026-12. In a client with Tasks, that is an MCP **task**, and the TaskStatus **widget** shows its progress.
4. For `order.created`, the model calls `get_order` with the `order_ref` for the lines, or `list_orders`, which shows the OrdersTable widget.

In Claude today (no Events support), the same flow starts with "anything new?" and `list_recent_events`.

## Client support (from the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix), December 2026)

- Claude (claude.ai, Desktop, Code): no Events support yet. **Uses `list_recent_events`.**
- ChatGPT: webhook delivery only.

## Tested live (December 2026)

In "miss naqvi's company": four orders (SO-0246 to SO-0249) each saved an `order.created` event, and the events queue processed each one. With the monthly target at 500, the order that took December's total to 513.30 saved exactly one `sales.threshold_reached`, and later orders saved no second one. Both Claude and ChatGPT showed the events through `list_recent_events` (`claude*.png`, `chatgpt*.png`).

## Tests

`test/events.test.ts` (43 tests):

- the webhook safety checks and the signature;
- emitting through `/mcp`: the payload is small, a failed or rolled-back order announces nothing, and the threshold event is sent only once;
- `events/poll`, `events/list`, `list_recent_events`;
- **tenant isolation:** company B never sees company A's events (poll, tool, row-level security, webhook), and a message naming A's event under B's envelope delivers nothing;
- delivery: signed and only to the company's own subscribers, **a duplicate delivery is ignored**, a failing webhook is retried without re-sending to the others, and a removed member gets nothing.

## Practice questions

Practice: 1 B, 2 C, 3 D, 4 C, 5 B, 6 A, 7 C, 8 C, 9 B, 10 D, 11 A, 12 D, 13 A, 14 A, 15 B

Score: 10/15 (missed 2, 7, 12, 14, 15).

## My change

I changed the most webhook subscriptions one person may keep from 5 to 6 (`MAX_SUBSCRIPTIONS_PER_USER` in `src/company-events.ts`), because a manager may want events in Slack, email, a dashboard, a phone app, a backup log and one spare tool. It's still a small cap, so one person can't make the server POST to dozens of outside URLs. The test in `test/events.test.ts` reads the same constant: 6 are allowed, a 7th is refused, and refreshing one you already have still works.

## Defence video

https://www.loom.com/share/08f37c9cd25d465d950c77c40600206b

## Reflection

- **What I learned:** how MCP Events work and how a server sends updates to clients.
- **What was hard and how I got past it:** event delivery, duplicate events and tenant security were confusing at first. I got past it by reviewing the questions and understanding why each answer was correct.
- **What I will learn next:** more about webhooks, event-driven systems, and how to test events in real projects.
