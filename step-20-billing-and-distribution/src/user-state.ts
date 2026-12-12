// Step 11: UserState, ONE Durable Object per signed-in user in a company.
//
// Why a Durable Object? The Worker forgets everything between calls (each
// call may reach a different copy), KV can be up to a minute out of date, and
// Neon is for business records. A draft order and a rate-limit count are small,
// short-lived and must be EXACT, so they live here: every request for one name
// reaches the same object, and the object handles them one at a time.
//
// The name is org:<orgId>:user:<userId>, built by tenantObjectName (step 07)
// from the VERIFIED token. No tool argument ever goes into it, so the model
// can't reach another user's or another company's draft.
//
// Everything that must survive is written to the object's own storage before
// it answers. Class fields would be lost when Cloudflare evicts an idle
// object, so this class keeps none.
//
// The /mcp handler stays stateless (createMcpHandler). This object holds
// APPLICATION state per user, not an MCP session (unlike the old McpAgent,
// which made one Durable Object per MCP session).
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { tenantObjectName, type TenantContext } from "./tenant";

// ---- The rules, in one place so the tool descriptions and tests share them.
export const WRITE_LIMIT = 20; // write-tool calls per user...
export const WRITE_WINDOW_MS = 60_000; // ...per rolling minute
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // a draft untouched this long is cleared
export const MAX_DRAFT_LINES = 20; // the same limit create_order has
export const MAX_LINE_QUANTITY = 1000;

export const draftItem = z.object({ product: z.string(), quantity: z.number().int() });
export const draftSchema = z.object({
  draft_id: z.string().describe("This draft's id. submit_draft stores it with the order, so a retry can't create a second order."),
  customer: z.string().nullable().describe("The shop the order is for, or null if not chosen yet."),
  items: z.array(draftItem).describe("The products and quantities so far, each product once."),
  updated_at: z.string().describe("When the draft last changed (UTC). It is cleared 24 hours after this."),
});
export type Draft = z.infer<typeof draftSchema>;

export type LimitResult = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number };
export type DraftChange = { ok: true; draft: Draft } | { ok: false; message: string };

// Storage keys inside ONE user's object. The object itself is already per
// user, so these never need a company or user in them.
const DRAFT = "draft";
const WRITES = "writes";

export class UserState extends DurableObject<Env> {
  // ---- Rate limit: a log of the last minute's write times.
  //
  // Requests to one object run one at a time. While this method waits on its
  // OWN storage, Cloudflare holds the other requests (the "input gate"), and
  // nothing else is awaited between reading the log and writing it back. So
  // two calls arriving at the same moment can never both take the 20th slot.
  async checkWriteLimit(now: number = Date.now()): Promise<LimitResult> {
    const recent = ((await this.ctx.storage.get<number[]>(WRITES)) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      // The oldest call in the window is the next one to expire.
      const retryAfterSeconds = Math.max(1, Math.ceil((recent[0] + WRITE_WINDOW_MS - now) / 1000));
      await this.ctx.storage.put(WRITES, recent);
      return { ok: false, retryAfterSeconds };
    }
    recent.push(now);
    await this.ctx.storage.put(WRITES, recent);
    return { ok: true, remaining: WRITE_LIMIT - recent.length };
  }

  // ---- The draft order.

  async getDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>(DRAFT)) ?? null;
  }

  // Adds products (quantities add up for a product already there) and/or sets
  // the customer. Checks the limits here, so a draft is always submittable in size.
  async addToDraft(change: { customer?: string; items: { product: string; quantity: number }[] }, now: number = Date.now()): Promise<DraftChange> {
    const current = await this.getDraft();
    const items = current ? current.items.map((i) => ({ ...i })) : [];
    for (const add of change.items) {
      const same = items.find((i) => i.product.toLowerCase() === add.product.toLowerCase());
      if (same) same.quantity += add.quantity;
      else items.push({ product: add.product, quantity: add.quantity });
    }
    if (items.length > MAX_DRAFT_LINES) {
      return { ok: false, message: `A draft can have at most ${MAX_DRAFT_LINES} different products, and this would make ${items.length}. Nothing was added.` };
    }
    const tooMany = items.find((i) => i.quantity > MAX_LINE_QUANTITY);
    if (tooMany) {
      return { ok: false, message: `"${tooMany.product}" would reach ${tooMany.quantity}, above the ${MAX_LINE_QUANTITY} limit for one line. Nothing was added.` };
    }
    const draft: Draft = {
      draft_id: current?.draft_id ?? crypto.randomUUID(),
      customer: change.customer ?? current?.customer ?? null,
      items,
      updated_at: new Date(now).toISOString(),
    };
    await this.ctx.storage.put(DRAFT, draft);
    // Every change pushes the clean-up back to 24 hours from now.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  async clearDraft(): Promise<boolean> {
    const had = (await this.ctx.storage.get(DRAFT)) !== undefined;
    await this.ctx.storage.delete(DRAFT);
    await this.ctx.storage.deleteAlarm();
    return had;
  }

  // After submit_draft saved the order: clear the draft only if it is still
  // the one that was submitted, so a draft started in the meantime survives.
  async clearDraftIfSubmitted(draftId: string): Promise<void> {
    const draft = await this.getDraft();
    if (draft?.draft_id === draftId) await this.clearDraft();
  }

  // ---- Clean-up. Cloudflare wakes the object for this even when no request
  // arrives. A draft changed since the alarm was set gets a new alarm instead.
  async alarm(): Promise<void> {
    const draft = await this.getDraft();
    if (!draft) return;
    const dueAt = Date.parse(draft.updated_at) + DRAFT_TTL_MS;
    if (Date.now() >= dueAt) await this.ctx.storage.delete(DRAFT);
    else await this.ctx.storage.setAlarm(dueAt);
  }
}

// The signed-in user's object. The name comes ONLY from the tenant context
// (the verified token plus D1), so the same name always finds the same draft,
// whichever copy of the Worker answers.
export function userStateFor(env: Pick<Env, "USER_STATE">, tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  // The binding is declared by name in cloudflare.config.ts, so its type
  // doesn't know the class; this says which class it is (the one above).
  const ns = env.USER_STATE as unknown as DurableObjectNamespace<UserState>;
  return ns.get(ns.idFromName(tenantObjectName(tenant)));
}

// The text a write tool returns when the limit is reached: what happened,
// that nothing changed, and exactly when to try again.
export function rateLimitMessage(retryAfterSeconds: number): string {
  return (
    `Rate limit reached: you can make at most ${WRITE_LIMIT} changes per minute, and nothing was changed. ` +
    `Wait ${retryAfterSeconds} seconds, then try the same call again. Retrying sooner will be refused again.`
  );
}
