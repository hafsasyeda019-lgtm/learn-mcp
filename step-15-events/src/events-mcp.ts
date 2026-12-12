// Step 15: the Events extension's MCP methods (io.modelcontextprotocol/events,
// Beta). Spec: https://modelcontextprotocol.io/extensions/events/overview
//
// The extension offers three ways to deliver an event. This server offers two:
//   poll     events/poll: the client asks "anything new since my cursor?"
//            every nextPollMs. Read straight from the outbox (events.ts).
//   webhook  events/subscribe: the client gives an https URL and a secret,
//            and the events queue POSTs each event there, signed
//            (event-delivery.ts, webhooks.ts). events/unsubscribe stops it.
//   push     events/stream is NOT offered: it holds one HTTP response open
//            for as long as the client listens, and this server is a
//            stateless Worker (createMcpHandler) that answers each request
//            and forgets it. events/list says so: no event type lists "push",
//            so a client never tries it (and would get "method not found").
//
// Every method acts for the CALLER'S company only: the company comes from
// the verified token (tenant.ts), and no method accepts a company or user ID.
// The event types take no arguments, so "arguments" is always {}.
import { z } from "zod";
import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import type { Tx } from "./db";
import { companyEventsFor, subscriptionId, type Subscription } from "./company-events";
import { decodeCursor, encodeCursor, EVENT_NAMES, EVENT_TYPES, EVENTS_EXTENSION, eventsAfter, latestSeq, type EventName } from "./events";
import type { TenantContext } from "./tenant";
import { checkWebhookUrl, dohResolve, secretBytes, verifyEndpoint, type Fetcher, type Resolver } from "./webhooks";

// How long a client should wait between polls when nothing is waiting.
export const POLL_EVERY_MS = 10_000;
export const MAX_POLL_EVENTS = 50;
// Webhook subscriptions expire; the client calls events/subscribe again
// (the same name and URL) before refreshBefore to keep one going.
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 60 * 1000;

export interface EventsDeps {
  tenant: TenantContext;
  // One transaction on the company's database (buildServer's `run`).
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
  env: Pick<Env, "COMPANY_EVENTS">;
  fetch?: Fetcher;
  resolve?: Resolver;
}

const eventName = z.string().max(100);
const noArguments = z.record(z.string(), z.unknown()).optional();

const listParams = z.object({ cursor: z.string().max(200).optional() });
const pollParams = z.object({
  name: eventName,
  arguments: noArguments,
  cursor: z.string().max(200).nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  maxEvents: z.number().int().min(1).optional(),
});
const subscribeParams = z.object({
  name: eventName,
  arguments: noArguments,
  delivery: z.object({ mode: z.literal("webhook"), url: z.string().max(500), secret: z.string().max(200) }),
  cursor: z.string().max(200).nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  ttlMs: z.number().int().min(0).nullable().optional(),
});
const unsubscribeParams = z.object({
  name: eventName,
  arguments: noArguments,
  delivery: z.object({ url: z.string().max(500) }),
});

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);
// The spec's CallbackEndpointError (-32027, a provisional number).
const CALLBACK_ENDPOINT_ERROR = -32027;

function knownName(name: string): EventName {
  if (!(EVENT_NAMES as readonly string[]).includes(name)) {
    throw invalid(`Unknown event "${name}". This server's events are: ${EVENT_NAMES.join(", ")} (see events/list).`);
  }
  return name as EventName;
}
function noArgs(args: Record<string, unknown> | undefined) {
  if (args && Object.keys(args).length) throw invalid("These events take no arguments: pass arguments {}. Your company comes from your sign-in.");
}

// The event types as events/list shows them: what each means, how it can be
// delivered, and the JSON Schema of its payload (from the same Zod schema
// the server checks before writing an event).
export function eventDescriptors() {
  return EVENT_NAMES.map((name) => ({
    name,
    title: EVENT_TYPES[name].title,
    description: EVENT_TYPES[name].description,
    delivery: ["poll", "webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: z.toJSONSchema(EVENT_TYPES[name].data),
  }));
}

export function attachEvents(server: McpServer, deps: EventsDeps): void {
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });
  const database = <T>(fn: (tx: Tx) => Promise<T>) =>
    deps.run(fn).catch(() => {
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database could not be reached just now. Try again in a moment.");
    });

  server.server.setRequestHandler("events/list", { params: listParams }, async () => ({
    resultType: "complete",
    events: eventDescriptors(),
  }));

  // Poll: everything after the client's cursor, oldest first. A null cursor
  // means "start from now": nothing is returned, only a cursor to keep.
  server.server.setRequestHandler("events/poll", { params: pollParams }, async (p) => {
    const name = knownName(p.name);
    noArgs(p.arguments);
    const limit = Math.min(p.maxEvents ?? 20, MAX_POLL_EVENTS);
    const orgId = deps.tenant.orgId;
    if (p.cursor === null || p.cursor === undefined) {
      const seq = await database((tx) => latestSeq(tx, orgId));
      return { resultType: "complete", events: [], cursor: encodeCursor(seq), truncated: false, hasMore: false, nextPollMs: POLL_EVERY_MS };
    }
    const after = decodeCursor(p.cursor);
    if (after === null) throw invalid("That cursor is not one this server gave out. Poll with cursor null to start from now.");
    const page = await database((tx) => eventsAfter(tx, orgId, { name, afterSeq: after, maxAgeMs: p.maxAgeMs, limit }));
    return {
      resultType: "complete",
      events: page.events.map((e) => ({ ...e, _meta: {} })),
      cursor: encodeCursor(page.lastSeq),
      truncated: false,
      hasMore: page.hasMore,
      nextPollMs: page.hasMore ? 0 : POLL_EVERY_MS,
    };
  });

  // Webhook: check the URL and secret, prove the endpoint wants our events
  // (the verification handshake), then save the subscription in the
  // company's CompanyEvents object. Calling it again refreshes it.
  server.server.setRequestHandler("events/subscribe", { params: subscribeParams }, async (p) => {
    const name = knownName(p.name);
    noArgs(p.arguments);
    if (!secretBytes(p.delivery.secret)) {
      throw invalid('delivery.secret must be "whsec_" followed by base64 of 24 to 64 random bytes.');
    }
    const resolve = deps.resolve ?? dohResolve;
    const checked = await checkWebhookUrl(p.delivery.url, resolve);
    if (!checked.ok) throw invalid(checked.reason);
    const url = checked.url.href;
    const id = await subscriptionId(deps.tenant.userId, name, url);
    const verified = await verifyEndpoint(deps.fetch ?? ((i, init) => fetch(i, init)), url, p.delivery.secret, id);
    if (!verified) {
      throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, "The webhook endpoint did not echo the verification challenge, so nothing was subscribed.", { reason: "challenge_failed" });
    }
    // Every subscription expires (null, "never", is capped too), so a
    // forgotten one stops by itself.
    const ttl = Math.min(Math.max(p.ttlMs ?? DEFAULT_TTL_MS, MIN_TTL_MS), MAX_TTL_MS);
    const now = Date.now();
    const sub: Subscription = {
      id,
      userId: deps.tenant.userId,
      name,
      url,
      secret: p.delivery.secret,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttl).toISOString(),
    };
    const saved = await companyEventsFor(deps.env, deps.tenant).save(sub, now);
    if (!saved.ok) throw new ProtocolError(-32025, saved.message); // ResourceExhausted
    const seq = await database((tx) => latestSeq(tx, deps.tenant.orgId));
    // Webhooks start from now: no replay of older events (cursor is the
    // current position, for the client's records).
    return { resultType: "complete", id, refreshBefore: sub.expiresAt, cursor: encodeCursor(seq), truncated: false };
  });

  // Only the caller's own subscription can be removed: its id is derived
  // from the caller's user ID, so another member's URL finds nothing.
  server.server.setRequestHandler("events/unsubscribe", { params: unsubscribeParams }, async (p) => {
    const name = knownName(p.name);
    noArgs(p.arguments);
    let url: string;
    try {
      url = new URL(p.delivery.url).href;
    } catch {
      throw invalid("delivery.url is not a valid URL.");
    }
    await companyEventsFor(deps.env, deps.tenant).remove(await subscriptionId(deps.tenant.userId, name, url));
    return { resultType: "complete" };
  });
}
