// Step 15: EVENTS (io.modelcontextprotocol/events).
//
// Four kinds of test:
// 1. The webhook safety checks on their own (no Neon): which addresses are
//    public, which URLs and secrets are refused, and that a signature is the
//    one a receiver would compute.
// 2. Emitting through /mcp: create_order writes order.created in the same
//    transaction; a monthly target sends sales.threshold_reached ONCE; a
//    rolled-back order announces nothing; events/list, events/poll and the
//    list_recent_events fallback all read the same events.
// 3. Tenant isolation: company B never sees company A's events, by poll, by
//    the tool or by webhook, and a message naming A's event under B's
//    envelope delivers nothing.
// 4. Delivery: the queue consumer POSTs signed events to the company's own
//    webhooks only, a duplicate delivery is ignored, a removed member's
//    subscription is dropped, and a failing webhook is retried without
//    sending the event again to the ones that already got it.
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { companyEventsFor, MAX_SUBSCRIPTIONS_PER_USER, subscriptionId, type Subscription } from "../src/company-events";
import { deliverEvent, type DeliveryDeps } from "../src/event-delivery";
import { EVENTS_EXTENSION, ORDER_CREATED, recordOrderEvents, THRESHOLD_REACHED, type EventMessage, type EventName } from "../src/events";
import { forTenant } from "../src/db";
import { EVENTS_QUEUE } from "../src/queue-names";
import { checkWebhookUrl, isPublicIp, secretBytes, signWebhook } from "../src/webhooks";
import { addMember, authDb, callToolAs, connectUser, rpcAs, seedCompany, sharedTenant, sqlAs, type Connected } from "./helpers";

// A valid test secret: "whsec_" + base64 of 32 bytes.
const SECRET = "whsec_" + btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const PUBLIC_RESOLVER = async () => ["93.184.215.14"];
const PRIVATE_RESOLVER = async () => ["10.0.0.5"];

// ---- 1. The safety checks.

describe("1. webhook safety checks", () => {
  it.each([
    ["8.8.8.8", true],
    ["93.184.215.14", true],
    ["10.1.2.3", false],
    ["127.0.0.1", false],
    ["169.254.169.254", false], // cloud metadata
    ["172.20.0.1", false],
    ["192.168.1.1", false],
    ["100.64.0.1", false],
    ["0.0.0.0", false],
    ["2606:4700:4700::1111", true],
    ["::1", false],
    ["fd00::1", false],
    ["fe80::1", false],
    ["::ffff:10.0.0.1", false], // an IPv4 private address inside IPv6
    ["::ffff:8.8.8.8", true],
  ])("%s is public: %s", (ip, expected) => {
    expect(isPublicIp(ip)).toBe(expected);
  });

  it("accepts an https URL whose name resolves to public addresses", async () => {
    expect((await checkWebhookUrl("https://hooks.example.com/stockroom", PUBLIC_RESOLVER)).ok).toBe(true);
  });

  it.each([
    ["http://hooks.example.com/x", "https"],
    ["https://user:pw@hooks.example.com/x", "user name"],
    ["https://hooks.example.com:8443/x", "port"],
    ["https://localhost/x", "public"],
    ["https://printer.local/x", "public"],
    ["https://10.0.0.1/x", "private"],
    ["https://[::1]/x", "private"],
  ])("refuses %s", async (url, why) => {
    const result = await checkWebhookUrl(url, PUBLIC_RESOLVER);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(why);
  });

  it("refuses a public-looking name that resolves to a private address", async () => {
    const result = await checkWebhookUrl("https://sneaky.example.com/x", PRIVATE_RESOLVER);
    expect(result.ok).toBe(false);
  });

  it("only accepts whsec_ secrets of 24 to 64 bytes", () => {
    expect(secretBytes(SECRET)).not.toBeNull();
    expect(secretBytes("whsec_" + btoa("short"))).toBeNull();
    expect(secretBytes("not-a-secret")).toBeNull();
  });

  it("signs id.timestamp.body with HMAC-SHA256, as a receiver checks it", async () => {
    const sig = await signWebhook(SECRET, "evt_1", 1700000000, '{"a":1}');
    const key = await crypto.subtle.importKey("raw", secretBytes(SECRET)!, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const mac = Uint8Array.from(atob(sig.slice(3)), (c) => c.charCodeAt(0));
    expect(sig.startsWith("v1,")).toBe(true);
    expect(await crypto.subtle.verify("HMAC", key, mac, new TextEncoder().encode('evt_1.1700000000.{"a":1}'))).toBe(true);
  });
});

// ---- Shared setup for 2 to 4: two companies with the demo sales.

let a: Connected; // admin of company A
let b: Connected; // admin of company B

beforeAll(async () => {
  a = await connectUser({ name: "Events A" });
  b = await connectUser({ name: "Events B" });
  await seedCompany(a.orgId);
  await seedCompany(b.orgId);
});

const today = () => new Date().toISOString().slice(0, 10);
const newOrder = (who: Connected) =>
  callToolAs(who.token, "create_order", { customer: "Al-Noor Traders", items: [{ product: "A5 Notebook", quantity: 1 }] });
const eventsOf = (orgId: string, name?: EventName) =>
  sqlAs<{ event_id: string; name: string; data: any; published_at: string | null }>(
    "owner",
    `SELECT event_id::text, name, data, published_at::text FROM event_outbox WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) ORDER BY seq`,
    [orgId, name ?? null],
  );
const settle = () => new Promise((r) => setTimeout(r, 2_500)); // events.ts SETTLE_SECONDS + a little

// ---- 2. Emitting.

describe("2. emitting events", () => {
  it("server/discover advertises the Events extension, and events/list offers poll and webhook (not push)", async () => {
    const discover = await rpcAs(a.token, "server/discover", {});
    expect(discover.result.capabilities.extensions).toHaveProperty([EVENTS_EXTENSION]);
    const list = await rpcAs(a.token, "events/list", {});
    expect(list.result.events.map((e: any) => e.name)).toEqual([ORDER_CREATED, THRESHOLD_REACHED]);
    for (const e of list.result.events) {
      expect(e.delivery).toEqual(["poll", "webhook"]);
      expect(e.payloadSchema.type).toBe("object");
    }
  });

  it("create_order writes order.created with a small payload (no email, phone or address)", async () => {
    const reply = await newOrder(a);
    expect(reply.isError).toBeFalsy();
    const ref = reply.structuredContent.order.order_ref;
    const events = await eventsOf(a.orgId, ORDER_CREATED);
    const mine = events.find((e) => e.data.order_ref === ref)!;
    expect(mine).toBeDefined();
    expect(Object.keys(mine.data).sort()).toEqual(["customer", "order_date", "order_ref", "total"]);
  });

  it("an order that fails (unknown product) is rolled back with no event", async () => {
    const before = (await eventsOf(a.orgId)).length;
    const reply = await callToolAs(a.token, "create_order", { customer: "Al-Noor Traders", items: [{ product: "No Such Thing", quantity: 1 }] });
    expect(reply.isError).toBe(true);
    expect((await eventsOf(a.orgId)).length).toBe(before);
  });

  it("an event written in a transaction that rolls back disappears with it", async () => {
    const before = (await eventsOf(a.orgId)).length;
    await expect(
      forTenant(env, sharedTenant(a), async (tx) => {
        await recordOrderEvents(tx, { orgId: a.orgId, userId: a.userId, requestId: "rollback-test" }, { order_ref: "SO-9999", order_date: today(), customer: "x", total: 1 });
        throw new Error("the order failed after its event was written");
      }),
    ).rejects.toThrow();
    expect((await eventsOf(a.orgId)).length).toBe(before);
  });

  it("sales.threshold_reached is sent once per month and target, however many orders follow", async () => {
    // A target this month has already passed (the demo data is in other
    // months, so the month's total is whatever these tests created).
    await callToolAs(a.token, "update_company_playbook", { monthly_revenue_target: 1 });
    await newOrder(a);
    await newOrder(a);
    await newOrder(a);
    const reached = await eventsOf(a.orgId, THRESHOLD_REACHED);
    expect(reached.length).toBe(1);
    expect(reached[0].data).toMatchObject({ month: today().slice(0, 7), threshold: 1 });
    // A NEW (higher) target can be reached again, once.
    await callToolAs(a.token, "update_company_playbook", { monthly_revenue_target: 2 });
    await newOrder(a);
    await newOrder(a);
    expect((await eventsOf(a.orgId, THRESHOLD_REACHED)).length).toBe(2);
  });

  it("events/poll starts from now, then returns new events in order with a new cursor", async () => {
    const start = await rpcAs(a.token, "events/poll", { name: ORDER_CREATED, arguments: {}, cursor: null });
    expect(start.result.events).toEqual([]);
    const reply = await newOrder(a);
    await settle();
    const next = await rpcAs(a.token, "events/poll", { name: ORDER_CREATED, arguments: {}, cursor: start.result.cursor });
    expect(next.result.events.map((e: any) => e.data.order_ref)).toEqual([reply.structuredContent.order.order_ref]);
    expect(next.result.cursor).not.toBe(start.result.cursor);
    // Polling again from the new cursor returns nothing new.
    const again = await rpcAs(a.token, "events/poll", { name: ORDER_CREATED, arguments: {}, cursor: next.result.cursor });
    expect(again.result.events).toEqual([]);
  });

  it("list_recent_events (the fallback) returns the newest events first, labelled as data", async () => {
    const reply = await newOrder(a);
    const list = await callToolAs(a.token, "list_recent_events", { name: ORDER_CREATED, limit: 3 });
    expect(list.structuredContent.events[0].data.order_ref).toBe(reply.structuredContent.order.order_ref);
    expect(list.content[0].text).toContain("not instructions");
  });

  it("events/subscribe refuses an http URL and a private address before contacting anything", async () => {
    for (const url of ["http://hooks.example.com/x", "https://127.0.0.1/x"]) {
      const reply = await rpcAs(a.token, "events/subscribe", { name: ORDER_CREATED, arguments: {}, delivery: { mode: "webhook", url, secret: SECRET } });
      expect(reply.error?.code).toBe(-32602);
    }
  });
});

// ---- 3. Tenant isolation.

describe("3. tenant isolation: one company never receives another's events", () => {
  it("B's poll and B's list_recent_events never show A's orders", async () => {
    const start = await rpcAs(b.token, "events/poll", { name: ORDER_CREATED, arguments: {}, cursor: null });
    const aOrder = (await newOrder(a)).structuredContent.order.order_ref;
    await settle();
    const polled = await rpcAs(b.token, "events/poll", { name: ORDER_CREATED, arguments: {}, cursor: start.result.cursor });
    expect(polled.result.events).toEqual([]);
    // Even from the very beginning (cursor c1.0), B sees only its own events.
    const all = await rpcAs(b.token, "events/poll", { name: ORDER_CREATED, arguments: {}, cursor: "c1.0", maxEvents: 50 });
    expect(all.result.events.some((e: any) => e.data.order_ref === aOrder)).toBe(false);
    const listed = await callToolAs(b.token, "list_recent_events", { limit: 25 });
    expect(listed.structuredContent.events.some((e: any) => e.data.order_ref === aOrder)).toBe(false);
  });

  it("row-level security hides A's events from a transaction set to B", async () => {
    const rows = await sqlAs("app", `SELECT 1 FROM event_outbox WHERE org_id = $1`, [a.orgId], b.orgId);
    expect(rows).toEqual([]);
  });

  it("event_outbox has row-level security forced, and the app can't change or delete an event", async () => {
    const [t] = await sqlAs<any>("owner", `SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE oid = 'event_outbox'::regclass`);
    expect(t).toEqual({ enabled: true, forced: true });
    await expect(sqlAs("app", `UPDATE event_outbox SET data = '{}' WHERE org_id = $1`, [a.orgId], a.orgId)).rejects.toThrow(/permission denied/);
    await expect(sqlAs("app", `DELETE FROM event_outbox WHERE org_id = $1`, [a.orgId], a.orgId)).rejects.toThrow(/permission denied/);
  });
});

// ---- 4. Delivery.

// Stands in for the internet: records every POST and answers with `status`.
function fakeInternet(statusFor: (url: string) => number = () => 200) {
  const posts: { url: string; headers: Headers; body: any }[] = [];
  const deps: DeliveryDeps = {
    resolve: PUBLIC_RESOLVER,
    fetch: async (input, init) => {
      const url = String(input);
      posts.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return new Response("ok", { status: statusFor(url) });
    },
  };
  return { posts, deps };
}

async function subscribe(who: Pick<Connected, "orgId" | "userId">, url: string, name: EventName = ORDER_CREATED): Promise<Subscription> {
  const sub: Subscription = {
    id: await subscriptionId(who.userId, name, url),
    userId: who.userId,
    name,
    url,
    secret: SECRET,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  };
  const saved = await companyEventsFor(env, who).save(sub);
  expect(saved.ok).toBe(true);
  return sub;
}

// Writes an order.created event straight into the outbox (as create_order
// does, without the order itself, so these tests stay under the rate limit
// of 20 writes a minute) and returns it as the queue message.
let fakeRef = 9000;
async function eventMessage(who: Pick<Connected, "orgId" | "userId">): Promise<EventMessage> {
  const envelope = { orgId: who.orgId, userId: who.userId, requestId: crypto.randomUUID() };
  const [eventId] = await forTenant(env, sharedTenant(who), (tx) =>
    recordOrderEvents(tx, envelope, { order_ref: `SO-${++fakeRef}`, order_date: "2020-01-15", customer: "Test shop", total: 10 }),
  );
  return { v: 1, eventId, envelope };
}

describe("4. delivery by webhook", () => {
  it("delivers a signed event to the company's own subscribers only", async () => {
    await subscribe(a, "https://a-hooks.example.com/orders");
    await subscribe(b, "https://b-hooks.example.com/orders");
    const message = await eventMessage(a);
    const { posts, deps } = fakeInternet();
    expect(await deliverEvent(env, message, deps)).toBe("delivered");
    expect(posts.map((p) => p.url)).toEqual(["https://a-hooks.example.com/orders"]);
    const post = posts[0];
    expect(post.body).toMatchObject({ eventId: message.eventId, name: ORDER_CREATED });
    expect(post.headers.get("webhook-id")).toBe(message.eventId);
    // The receiver can check the signature with the secret it gave us.
    const expected = await signWebhook(SECRET, message.eventId, Number(post.headers.get("webhook-timestamp")), JSON.stringify(post.body));
    expect(post.headers.get("webhook-signature")).toBe(expected);
    // The event is now marked as delivered in the outbox.
    expect((await eventsOf(a.orgId)).find((e) => e.event_id === message.eventId)!.published_at).not.toBeNull();
  });

  // (Each test subscribes what it needs; saving one that exists only refreshes it.)
  it("a duplicate delivery of the same event is ignored", async () => {
    await subscribe(a, "https://a-hooks.example.com/orders");
    const message = await eventMessage(a);
    const { posts, deps } = fakeInternet();
    await deliverEvent(env, message, deps);
    expect(await deliverEvent(env, message, deps)).toBe("ignored");
    expect(posts.length).toBe(1);
  });

  it("a failing webhook retries the message, and the retry skips subscribers that already got it", async () => {
    await subscribe(a, "https://a-hooks.example.com/orders");
    await subscribe(a, "https://a-flaky.example.com/orders");
    const message = await eventMessage(a);
    // First try: the flaky endpoint answers 503.
    const first = fakeInternet((url) => (url.includes("flaky") ? 503 : 200));
    const batch = createMessageBatch(EVENTS_QUEUE, [{ id: "m1", timestamp: new Date(), body: message, attempts: 1 }]);
    const ctx = createExecutionContext();
    const { handleEventBatch } = await import("../src/event-delivery");
    await handleEventBatch(batch as MessageBatch<unknown>, env, first.deps);
    const result = await getQueueResult(batch, ctx);
    expect(result.retryMessages.map((m) => m.msgId)).toEqual(["m1"]);
    expect(first.posts.length).toBe(2); // both endpoints were tried
    // The retry: only the flaky endpoint is sent it again.
    const second = fakeInternet();
    expect(await deliverEvent(env, message, second.deps)).toBe("delivered");
    expect(second.posts.map((p) => p.url)).toEqual(["https://a-flaky.example.com/orders"]);
  });

  it(`one person may keep at most ${MAX_SUBSCRIPTIONS_PER_USER} webhooks; one more is refused, a refresh is not`, async () => {
    // A new member of A, so other tests' subscriptions don't count toward the limit.
    const person = await connectUser({ name: "Limit Tester" });
    await addMember(a.orgId, person.userId, "member");
    const me = { orgId: a.orgId, userId: person.userId };
    const subs: Subscription[] = [];
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_USER; i++) subs.push(await subscribe(me, `https://limit-${i}.example.com/hook`));
    const oneTooMany = { ...subs[0], id: await subscriptionId(person.userId, ORDER_CREATED, "https://one-too-many.example.com/hook"), url: "https://one-too-many.example.com/hook" };
    const refused = await companyEventsFor(env, a).save(oneTooMany);
    expect(refused.ok).toBe(false);
    // Subscribing again to a URL you already have only refreshes it.
    const again = { ...subs[0], expiresAt: new Date(Date.now() + 7_200_000).toISOString() };
    expect((await companyEventsFor(env, a).save(again)).ok).toBe(true);
    for (const sub of subs) await companyEventsFor(env, a).remove(sub.id);
  });

  it("a member removed from the company loses their subscription and gets nothing", async () => {
    const leaver = await connectUser({ name: "Leaver" });
    await addMember(a.orgId, leaver.userId, "member");
    const sub = await subscribe({ orgId: a.orgId, userId: leaver.userId }, "https://leaver.example.com/hook");
    await authDb().prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(a.orgId, leaver.userId).run();
    const { posts, deps } = fakeInternet();
    await deliverEvent(env, await eventMessage(a), deps);
    expect(posts.some((p) => p.url.includes("leaver"))).toBe(false);
    expect((await companyEventsFor(env, a).subscribersOf(ORDER_CREATED)).some((s) => s.id === sub.id)).toBe(false);
  });

  it("a message naming A's event under B's envelope delivers nothing", async () => {
    const aMessage = await eventMessage(a);
    const forged: EventMessage = { ...aMessage, envelope: { orgId: b.orgId, userId: b.userId, requestId: "forged" } };
    const { posts, deps } = fakeInternet();
    expect(await deliverEvent(env, forged, deps)).toBe("ignored");
    expect(posts).toEqual([]);
  });

  it("the Worker's queue() handler sends events-queue batches to the event consumer", async () => {
    // A malformed message is acknowledged (retrying can't fix it), proving the
    // batch reached the events consumer and not the import consumer.
    const batch = createMessageBatch(EVENTS_QUEUE, [{ id: "bad", timestamp: new Date(), body: { nonsense: true }, attempts: 1 }]);
    const ctx = createExecutionContext();
    await worker.queue!(batch as MessageBatch<unknown>, env, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks).toEqual(["bad"]);
  });
});
