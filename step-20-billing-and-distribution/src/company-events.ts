// Step 15: CompanyEvents, one Durable Object per COMPANY, holding that
// company's webhook subscriptions and which events each one has received.
//
// Why per company and not per user (the trade-off, also in NOTES.md):
// - sales.threshold_reached is a company-wide event. With subscriptions in
//   each user's UserState, delivery would have to find every subscribed user
//   of the company first, and there is no list of Durable Objects to search.
//   Here, one object answers "who in company X wants order.created?".
// - The cost: this one object holds every member's subscriptions, so it
//   checks who is asking itself (each subscription records its user, and only
//   that user may change or remove it), and it caps how many it keeps.
// - Strong consistency, like UserState: a new subscription is seen by the
//   very next delivery, which KV (up to a minute stale) couldn't promise.
//
// The object is named org:<orgId> by the tenant helper, from the verified
// token or the queue message's re-checked envelope, never from tool input,
// so company A's object can never hold or hand out company B's subscriptions.
// Nothing is kept in the Worker's memory between requests: all of it lives
// in this object's storage.
import { DurableObject } from "cloudflare:workers";
import type { EventName } from "./events";
import { tenantObjectName, type TenantContext } from "./tenant";

export interface Subscription {
  id: string; // derived from user, event and URL, so subscribing again refreshes it
  userId: string;
  name: EventName;
  url: string;
  secret: string; // the client's whsec_ secret, used to sign deliveries
  createdAt: string;
  expiresAt: string; // every subscription expires; the client refreshes it before then
}

export const MAX_SUBSCRIPTIONS_PER_COMPANY = 25;
export const MAX_SUBSCRIPTIONS_PER_USER = 6; // my change (step 15 defence): was 5
// "Already delivered" marks are kept this long, longer than the queue's
// retries and the sweep's window, so a late duplicate is still recognised.
export const DELIVERED_TTL_MS = 8 * 24 * 60 * 60 * 1000;
const CLEANUP_EVERY_MS = 24 * 60 * 60 * 1000;

const SUB = "sub:";
const DELIVERED = "delivered:";

export async function subscriptionId(userId: string, name: string, url: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${userId}\n${name}\n${url}`));
  return "sub_" + [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type SaveResult = { ok: true; subscription: Subscription } | { ok: false; message: string };

export class CompanyEvents extends DurableObject<Env> {
  private async all(): Promise<Subscription[]> {
    return [...(await this.ctx.storage.list<Subscription>({ prefix: SUB })).values()];
  }

  // Adds a subscription, or refreshes one with the same id (new expiry and
  // secret). Requests to one object run one at a time, so the limits can't be
  // passed by two calls at once.
  async save(sub: Subscription, now: number = Date.now()): Promise<SaveResult> {
    const live = (await this.all()).filter((s) => Date.parse(s.expiresAt) > now);
    const isRefresh = live.some((s) => s.id === sub.id);
    if (!isRefresh) {
      if (live.length >= MAX_SUBSCRIPTIONS_PER_COMPANY) {
        return { ok: false, message: `Your company already has ${MAX_SUBSCRIPTIONS_PER_COMPANY} webhook subscriptions, the most allowed. Remove one with events/unsubscribe first.` };
      }
      if (live.filter((s) => s.userId === sub.userId).length >= MAX_SUBSCRIPTIONS_PER_USER) {
        return { ok: false, message: `You already have ${MAX_SUBSCRIPTIONS_PER_USER} webhook subscriptions, the most allowed per person. Remove one with events/unsubscribe first.` };
      }
    }
    await this.ctx.storage.put(SUB + sub.id, sub);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + CLEANUP_EVERY_MS);
    return { ok: true, subscription: sub };
  }

  // Removes one subscription, but only the caller's own (the id includes the user).
  async remove(id: string): Promise<boolean> {
    return this.ctx.storage.delete(SUB + id);
  }

  // The live subscriptions for one event type, for delivery.
  async subscribersOf(name: EventName, now: number = Date.now()): Promise<Subscription[]> {
    return (await this.all()).filter((s) => s.name === name && Date.parse(s.expiresAt) > now);
  }

  // Dedup: has this subscription already been sent this event?
  async wasDelivered(subId: string, eventId: string): Promise<boolean> {
    return (await this.ctx.storage.get(`${DELIVERED}${subId}:${eventId}`)) !== undefined;
  }

  async markDelivered(subId: string, eventId: string, now: number = Date.now()): Promise<void> {
    await this.ctx.storage.put(`${DELIVERED}${subId}:${eventId}`, now);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + CLEANUP_EVERY_MS);
  }

  // Daily clean-up: drop expired subscriptions and old delivery marks.
  async alarm(): Promise<void> {
    const now = Date.now();
    const expired = (await this.all()).filter((s) => Date.parse(s.expiresAt) <= now).map((s) => SUB + s.id);
    const marks = await this.ctx.storage.list<number>({ prefix: DELIVERED });
    const old = [...marks].filter(([, at]) => at < now - DELIVERED_TTL_MS).map(([key]) => key);
    // delete() takes at most 128 keys at a time.
    const keys = [...expired, ...old];
    for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
    if ((await this.all()).length > 0 || marks.size > old.length) await this.ctx.storage.setAlarm(now + CLEANUP_EVERY_MS);
  }
}

// The company's object, named org:<orgId> by the tenant helper.
export function companyEventsFor(env: Pick<Env, "COMPANY_EVENTS">, tenant: Pick<TenantContext, "orgId">): DurableObjectStub<CompanyEvents> {
  const ns = env.COMPANY_EVENTS as unknown as DurableObjectNamespace<CompanyEvents>;
  return ns.get(ns.idFromName(tenantObjectName({ orgId: tenant.orgId, userId: "" }, "org")));
}
