// Step 15: DELIVERING events, in the background.
//
// 1. The events queue's consumer (handleEventBatch): one message per event.
//    For each of the company's webhook subscriptions to that event type it
//      - re-checks the SUBSCRIBER is still a member of the company (they may
//        have been removed since they subscribed); if not, it removes the
//        subscription and sends nothing;
//      - skips a subscription that already received this event (dedup: the
//        queue delivers at least once, and the sweep may send an event again);
//      - re-checks the webhook URL (https, public address) and POSTs the
//        signed event without following redirects;
//    then marks the event published. A failed POST retries the message
//    (only the subscriptions that didn't get it yet are tried again).
// 2. The dead-letter consumer: an event that kept failing is marked
//    published with a log line, so the sweep doesn't send it forever.
// 3. The hourly sweep (sweepOutbox, the scheduled() handler): events whose
//    queue send failed after the commit are still in the outbox with
//    published_at NULL; the sweep queues them again. That is what makes "a
//    failed send after the commit never loses an event" true.
//
// Who runs this: no person. It runs as the service identity
// "service:event-delivery" with the least it needs (read one company's events
// and mark them published), and every log line says so (book lesson 20.14).
// The company always comes from the message's envelope, re-checked in D1;
// subscriptions come only from that company's own CompanyEvents object.
import { forTenant, type TenantDatabases } from "./db";
import { companyEventsFor, type CompanyEvents } from "./company-events";
import { loadEvent, markPublished, unpublishedEvents, type EventMessage } from "./events";
import { EVENTS_DLQ } from "./queue-names";
import { recheckEnvelope, type TenantContext, type Tier } from "./tenant";
import { checkWebhookUrl, dohResolve, postSigned, type Fetcher, type Resolver } from "./webhooks";

export const SERVICE_USER = "service:event-delivery";

type DeliveryEnv = TenantDatabases & {
  AUTH_DB: D1Database;
  COMPANY_EVENTS: Env["COMPANY_EVENTS"];
  EVENTS?: Queue<EventMessage>;
};

// Outside connections, passed in so tests can stand in for the internet.
export interface DeliveryDeps {
  fetch: Fetcher;
  resolve: Resolver;
}
export const defaultDeps: DeliveryDeps = { fetch: (input, init) => fetch(input, init), resolve: dohResolve };

// The tenant context the service runs under: the company, re-checked in D1,
// and no person behind it.
function serviceTenant(orgId: string, company: { tier: Tier; dbBinding: string | null }, requestId: string): TenantContext {
  return { orgId, userId: SERVICE_USER, role: "member", tier: company.tier, dbBinding: company.dbBinding, clientId: SERVICE_USER, requestId };
}

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify({ actor: SERVICE_USER, ...fields }));

export type DeliveryOutcome = "delivered" | "ignored" | "gave_up";

// Thrown when some webhook didn't take the event: the message is retried.
export class RetryDelivery extends Error {}

export async function deliverEvent(env: DeliveryEnv, message: EventMessage, deps: DeliveryDeps = defaultDeps): Promise<DeliveryOutcome> {
  const { envelope, eventId } = message;
  // The company may have been deleted since: then there is nothing to send.
  const check = await recheckEnvelope(env.AUTH_DB, envelope);
  if (!check.company) return "ignored";
  const tenant = serviceTenant(envelope.orgId, check.company, envelope.requestId);

  // WHERE org_id + row-level security: an event ID from another company finds nothing.
  const event = await forTenant(env, tenant, (tx) => loadEvent(tx, envelope.orgId, eventId));
  if (!event) return "ignored";
  if (event.publishedAt) return "ignored"; // already done (a duplicate message)

  const store: DurableObjectStub<CompanyEvents> = companyEventsFor(env, { orgId: envelope.orgId });
  const subscribers = await store.subscribersOf(event.name);
  const { publishedAt: _p, ...occurrence } = event;
  let failed = 0;
  for (const sub of subscribers) {
    // The subscriber's right to the event is checked NOW, not when they subscribed.
    const member = await recheckEnvelope(env.AUTH_DB, { orgId: envelope.orgId, userId: sub.userId, requestId: envelope.requestId });
    if (member.role === null) {
      await store.remove(sub.id);
      log({ msg: "events: subscriber no longer a member, subscription removed", orgId: envelope.orgId, subscriptionId: sub.id });
      continue;
    }
    if (await store.wasDelivered(sub.id, eventId)) continue;
    const url = await checkWebhookUrl(sub.url, deps.resolve);
    if (!url.ok && url.transient) {
      // DNS trouble may pass: keep the subscription and try again later.
      failed++;
      log({ msg: "events: webhook host could not be looked up, will retry", orgId: envelope.orgId, subscriptionId: sub.id });
      continue;
    }
    if (!url.ok) {
      // It passed when they subscribed, so its address changed to one that
      // is never allowed (private or local). Stop using it.
      await store.remove(sub.id);
      log({ msg: "events: webhook URL failed its check, subscription removed", orgId: envelope.orgId, subscriptionId: sub.id, reason: url.reason });
      continue;
    }
    const res = await postSigned(deps.fetch, sub.url, sub.secret, eventId, { ...occurrence, cursor: null }, { "X-MCP-Subscription-Id": sub.id });
    if (res.ok) {
      await store.markDelivered(sub.id, eventId);
    } else if (res.status === 410) {
      // 410 Gone: the receiver says this subscription is finished.
      await store.remove(sub.id);
    } else {
      failed++;
      log({ msg: "events: webhook delivery failed, will retry", orgId: envelope.orgId, subscriptionId: sub.id, eventId, status: res.status });
    }
  }
  if (failed > 0) throw new RetryDelivery(`${failed} webhook(s) did not accept event ${eventId}.`);
  await forTenant(env, tenant, (tx) => markPublished(tx, envelope.orgId, eventId));
  log({ msg: "events: delivered", orgId: envelope.orgId, eventId, name: event.name, subscribers: subscribers.length });
  return "delivered";
}

// The dead-letter queue: the event kept failing for some webhook. Give up on
// it (the receivers that missed it can still find it with events/poll or
// list_recent_events) and mark it published, so the sweep stops sending it.
export async function giveUpOnEvent(env: DeliveryEnv, message: EventMessage): Promise<DeliveryOutcome> {
  const check = await recheckEnvelope(env.AUTH_DB, message.envelope);
  if (!check.company) return "ignored";
  const tenant = serviceTenant(message.envelope.orgId, check.company, message.envelope.requestId);
  await forTenant(env, tenant, (tx) => markPublished(tx, message.envelope.orgId, message.eventId));
  log({ msg: "events: gave up after repeated failures", orgId: message.envelope.orgId, eventId: message.eventId });
  return "gave_up";
}

const isEventMessage = (body: unknown): body is EventMessage => {
  const m = body as Partial<EventMessage> | null;
  return !!m && m.v === 1 && typeof m.eventId === "string" && typeof m.envelope?.orgId === "string" && typeof m.envelope?.userId === "string";
};

// The queue() handler's body for the events queue and its dead-letter queue.
// Each message is acknowledged or retried on its own.
export async function handleEventBatch(batch: MessageBatch<unknown>, env: DeliveryEnv, deps: DeliveryDeps = defaultDeps): Promise<Record<string, DeliveryOutcome>> {
  const deadLetters = batch.queue === EVENTS_DLQ;
  const outcomes: Record<string, DeliveryOutcome> = {};
  for (const msg of batch.messages) {
    if (!isEventMessage(msg.body)) {
      msg.ack(); // malformed: retrying can't fix it
      continue;
    }
    try {
      outcomes[msg.id] = deadLetters ? await giveUpOnEvent(env, msg.body) : await deliverEvent(env, msg.body, deps);
      msg.ack();
    } catch (err) {
      if (!(err instanceof RetryDelivery)) console.error(JSON.stringify({ actor: SERVICE_USER, msg: "events: delivery error, will retry", error: (err as Error).message }));
      msg.retry();
    }
  }
  return outcomes;
}

// ---- The hourly sweep.

// Events still unpublished after this long were lost on the way to the queue
// (the queue's own retries are long done by then).
export const SWEEP_AFTER_MINUTES = 15;

// Hourly, not every minute: each company's check wakes its Neon database, and
// a database woken every few minutes never sleeps, which uses up the free
// plan's compute hours.
export async function sweepOutbox(env: DeliveryEnv & { EVENTS: Queue<EventMessage> }): Promise<number> {
  const { results: companies } = await env.AUTH_DB.prepare(
    `SELECT o.id AS orgId, t.tier AS tier, t.db_binding AS dbBinding FROM organization o LEFT JOIN tenant t ON t.org_id = o.id LIMIT 1000`,
  ).all<{ orgId: string; tier: string | null; dbBinding: string | null }>();
  let queued = 0;
  for (const c of companies) {
    const tier: Tier = c.tier === "enterprise" ? "enterprise" : "shared";
    const tenant = serviceTenant(c.orgId, { tier, dbBinding: tier === "enterprise" ? c.dbBinding : null }, `sweep:${crypto.randomUUID()}`);
    try {
      const lost = await forTenant(env, tenant, (tx) => unpublishedEvents(tx, c.orgId, SWEEP_AFTER_MINUTES, 100));
      if (!lost.length) continue;
      await env.EVENTS.sendBatch(lost.map((e) => ({ body: { v: 1, eventId: e.eventId, envelope: { orgId: c.orgId, userId: e.userId, requestId: e.requestId } } })));
      queued += lost.length;
      log({ msg: "events: sweep queued undelivered events again", orgId: c.orgId, count: lost.length });
    } catch (err) {
      // One company's database being down must not stop the others.
      log({ msg: "events: sweep failed for a company", orgId: c.orgId, error: (err as Error).message });
    }
  }
  return queued;
}
