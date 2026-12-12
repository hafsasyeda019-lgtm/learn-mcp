// Step 20: plans, usage enforcement and Stripe.
//
// The plan check stays on the server (book lesson 20.15). A widget may show
// what a company has used and link to an upgrade, but it never decides
// whether a tool may run. Every tool call goes through planGuard below, which
// reads the company's plan, asks the company's UsageMeter whether this call
// fits, and only then lets the tool run.
//
// Stripe is called with fetch, not a client library: the server uses three
// endpoints (create a Checkout Session, and read the events webhook sends),
// and a dependency would be more code to review than those requests.
//
// The webhook is the one request with no access token. It proves itself with
// Stripe's HMAC signature over the raw body, then uses the session or
// customer ID to find the company (db.ts withStripeSession/withStripeCustomer,
// each with a narrow row-level-security policy). It never trusts metadata on
// the event, because a client can set that.
import {
  CLIENT_CAPABILITIES_META_KEY,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { forBilling, withStripeCustomer, withStripeSession, type Tx } from "./db";
import { limitMessage, periodOf, usageMeterFor, type MeterDenial, type Usage } from "./usage-meter";
import { isPlan, nextPlan, PLAN_LIMITS, type Plan } from "./plans";
import { tenantKey, toRole, type TenantContext } from "./tenant";

const PLAN_CACHE_SECONDS = 60;

// Read a company's plan. No row means the free plan, so a new company never
// has to be provisioned before its first call.
export async function planForCompany(env: Pick<Env, "HYPERDRIVE">, orgId: string): Promise<Plan> {
  const rows = await forBilling(env, orgId, (tx) =>
    tx.query<{ plan: string }>("SELECT plan FROM company_plan WHERE org_id = $1", [orgId]),
  );
  return isPlan(rows[0]?.plan) ? rows[0].plan : "free";
}

// The plan changes rarely, so the per-call guard keeps it in KV for a minute.
// The webhook deletes the entry when the plan changes, but KV can serve an old
// copy for up to a minute elsewhere, so a change reaches the guard within
// about a minute. Where a minute matters (get_my_plan, upgrade_plan, spending
// a report or import, and background work) planForCompany reads Neon instead.
export async function cachedPlan(env: Pick<Env, "HYPERDRIVE" | "CACHE">, tenant: Pick<TenantContext, "orgId">): Promise<Plan> {
  const key = tenantKey(tenant, "plan");
  const hit = await env.CACHE.get(key);
  if (isPlan(hit)) return hit;
  const plan = await planForCompany(env, tenant.orgId);
  await env.CACHE.put(key, plan, { expirationTtl: PLAN_CACHE_SECONDS });
  return plan;
}

async function invalidatePlanCache(env: Pick<Env, "CACHE">, orgId: string): Promise<void> {
  await env.CACHE.delete(tenantKey({ orgId }, "plan")).catch(() => {});
}

const billingError = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

// Tools that must keep working when a company is at its limit: a person has
// to be able to see the plan and start an upgrade.
export const BILLING_EXEMPT = new Set(["get_my_plan", "upgrade_plan"]);

type GuardEnv = Pick<Env, "HYPERDRIVE" | "CACHE" | "USAGE_METER" | "BETTER_AUTH_URL" | "SHOW_BILLING">;

// Off for a ChatGPT directory listing: OpenAI's plugin guidelines (5.1) allow
// no plans, no upgrade promotion and no checkout link. The limits still apply.
export const showsBilling = (env: Pick<Env, "SHOW_BILLING">): boolean => (env.SHOW_BILLING as string) !== "off";

async function limitReached(env: GuardEnv, tenant: TenantContext, denial: Exclude<MeterDenial, { ok: true }>, signingKey: string): Promise<CallToolResult> {
  const show = showsBilling(env);
  const url = show && tenant.role === "admin" && denial.plan !== "team"
    ? await upgradeLink(env.BETTER_AUTH_URL, signingKey, tenant, nextPlan(denial.plan))
    : undefined;
  return billingError(limitMessage(denial, url, show));
}

// Counts one report or import, called by the tool right before it starts the
// work (after any confirmation). Returns the error to send back, or null.
export async function spendOne(env: GuardEnv, tenant: TenantContext, tool: string, signingKey: string): Promise<CallToolResult | null> {
  try {
    const result = await usageMeterFor(env, tenant).spend(await planForCompany(env, tenant.orgId), tool);
    return result.ok ? null : await limitReached(env, tenant, result, signingKey);
  } catch {
    return billingError(CHECK_FAILED);
  }
}

// The work never started, so it costs nothing. Best effort: a failed refund
// must not hide the tool's own error.
export async function refundOne(env: Pick<Env, "USAGE_METER">, tenant: TenantContext, tool: string): Promise<void> {
  await usageMeterFor(env, tenant).refund(tool).catch(() => {});
}

// What a costly call says before it runs: its share of the month's limit.
export async function costText(env: GuardEnv, tenant: TenantContext): Promise<string> {
  const plan = await planForCompany(env, tenant.orgId);
  const { usage } = await usageMeterFor(env, tenant).read(plan);
  const limit = PLAN_LIMITS[plan].reports;
  const left = Math.max(limit - usage.reports - 1, 0);
  return `It uses 1 of your company's ${limit} sales reports for this month (${usage.reports} used so far; ${left} left after this one).`;
}

// Background work asks this at each run-time check: does the company's plan,
// as it is NOW, still cover this work? A cancellation while a report or import
// is queued must stop it. Returns why it stopped, or null to go on. It throws
// if the plan can't be read, so the queue or Workflow retries.
export async function planStopReason(env: Pick<Env, "HYPERDRIVE" | "USAGE_METER">, tenant: Pick<TenantContext, "orgId" | "userId">, work: "import" | "year_end" | "range"): Promise<string | null> {
  const plan = await planForCompany(env, tenant.orgId);
  const limits = PLAN_LIMITS[plan];
  if (work === "year_end") return limits.yearEndReports ? null : `Stopped: the company's plan is now ${limits.label}, which does not include year-end reports.`;
  const limit = work === "import" ? limits.imports : limits.reports;
  if (limit <= 0) return `Stopped: the company's plan is now ${limits.label}, which does not include bulk imports.`;
  // This work was counted when it started, so it fits while used <= limit.
  const { usage } = await usageMeterFor(env, tenant).read(plan);
  const used = work === "import" ? usage.imports : usage.reports;
  return used > limit ? `Stopped: the company's plan is now ${limits.label}, and this month's usage is already over its limit.` : null;
}

const CHECK_FAILED = "The plan and usage check could not be made just now, so nothing ran and nothing was changed. Try the same call again in a moment.";

// The one guard every metered tool passes through (wired once, in index.ts).
// It fails closed: if the plan or the meter can't be read, nothing runs.
export async function planGuard(
  env: GuardEnv,
  tenant: TenantContext,
  tool: string,
  signingKey: string,
): Promise<CallToolResult | null> {
  if (BILLING_EXEMPT.has(tool)) return null;
  try {
    const plan = await cachedPlan(env, tenant);
    const result = await usageMeterFor(env, tenant).checkAndCount(plan, tool);
    if (result.ok) return null;
    return await limitReached(env, tenant, result, signingKey);
  } catch {
    return billingError(CHECK_FAILED);
  }
}

const RANK: Record<Plan, number> = { free: 0, pro: 1, team: 2 };
export const isUpgrade = (from: Plan, to: Plan): boolean => RANK[to] > RANK[from];

// ---- What get_my_plan and its widget show.

export interface PlanView {
  plan: Plan;
  plan_name: string;
  price: string;
  period: string;
  usage: Usage;
  limits: { calls: number; reports: number; imports: number; year_end_reports: boolean };
  remaining: { calls: number; reports: number; imports: number };
  is_admin: boolean;
  upgrade_plan: Plan | null;
  upgrade_url: string | null;
}

export async function planView(
  env: Pick<Env, "HYPERDRIVE" | "CACHE" | "USAGE_METER" | "BETTER_AUTH_URL">,
  tenant: TenantContext,
  signingKey: string,
): Promise<PlanView> {
  const plan = await planForCompany(env, tenant.orgId);
  const { usage } = await usageMeterFor(env, tenant).read(plan);
  const limits = PLAN_LIMITS[plan];
  const upgrade = plan === "team" ? null : nextPlan(plan);
  return {
    plan,
    plan_name: limits.label,
    price: limits.price,
    period: periodOf(),
    usage,
    limits: { calls: limits.calls, reports: limits.reports, imports: limits.imports, year_end_reports: limits.yearEndReports },
    remaining: {
      calls: Math.max(limits.calls - usage.calls, 0),
      reports: Math.max(limits.reports - usage.reports, 0),
      imports: Math.max(limits.imports - usage.imports, 0),
    },
    is_admin: tenant.role === "admin",
    upgrade_plan: upgrade,
    upgrade_url: upgrade && tenant.role === "admin"
      ? await upgradeLink(env.BETTER_AUTH_URL, signingKey, tenant, upgrade)
      : null,
  };
}

// ---- Signed upgrade links.
//
// The link is opened in a browser, where there is no MCP token. It carries the
// company, user, plan and an expiry, all signed with the same Worker secret
// the confirmation codec uses. The checkout route verifies the signature and
// checks the person's current role in D1 before it talks to Stripe.

const LINK_TTL_SECONDS = 60 * 60;

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function hmac(key: string, text: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(text)));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const linkPayload = (orgId: string, userId: string, plan: Plan, exp: number) => `${orgId}\n${userId}\n${plan}\n${exp}`;

export async function upgradeLink(baseUrl: string, key: string, tenant: Pick<TenantContext, "orgId" | "userId">, plan: Plan): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + LINK_TTL_SECONDS;
  const sig = b64url(await hmac(key, linkPayload(tenant.orgId, tenant.userId, plan, exp)));
  const url = new URL("/billing/start", baseUrl);
  url.searchParams.set("org", tenant.orgId);
  url.searchParams.set("user", tenant.userId);
  url.searchParams.set("plan", plan);
  url.searchParams.set("exp", String(exp));
  url.searchParams.set("sig", sig);
  return url.toString();
}

export interface UpgradeLink {
  orgId: string;
  userId: string;
  plan: Plan;
  exp: number;
}

export async function verifyUpgradeLink(key: string, url: URL, now = Math.floor(Date.now() / 1000)): Promise<UpgradeLink | null> {
  const orgId = url.searchParams.get("org");
  const userId = url.searchParams.get("user");
  const plan = url.searchParams.get("plan");
  const exp = Number(url.searchParams.get("exp"));
  const sig = url.searchParams.get("sig");
  if (!orgId || !userId || !isPlan(plan) || !Number.isInteger(exp) || exp < now || !sig) return null;
  const expected = await hmac(key, linkPayload(orgId, userId, plan, exp));
  let given: Uint8Array;
  try {
    given = Uint8Array.from(atob(sig.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  if (!equalBytes(given, expected)) return null;
  return { orgId, userId, plan, exp };
}

// ---- Stripe Checkout.

export class BillingNotConfigured extends Error {
  constructor() {
    super("Stripe billing is not configured on this server yet.");
  }
}

interface CheckoutSession {
  id: string;
  url: string;
}

async function stripePost(secret: string, path: string, body: URLSearchParams): Promise<Record<string, unknown>> {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  if (!response.ok) {
    // Stripe's error text can name a configuration problem (a bad price ID,
    // a test/live key mix), so log it without the request's arguments.
    console.error(JSON.stringify({ event: "stripe.error", status: response.status, path, body: (await response.text()).slice(0, 500) }));
    throw new Error(`Stripe returned HTTP ${response.status}.`);
  }
  return response.json<Record<string, unknown>>();
}

export async function createCheckoutSession(
  env: Pick<Env, "HYPERDRIVE" | "STRIPE_SECRET_KEY" | "STRIPE_PRICE_PRO" | "STRIPE_PRICE_TEAM" | "BETTER_AUTH_URL">,
  orgId: string,
  plan: Exclude<Plan, "free">,
): Promise<string> {
  const secret = env.STRIPE_SECRET_KEY;
  const price = plan === "pro" ? env.STRIPE_PRICE_PRO : env.STRIPE_PRICE_TEAM;
  if (!secret || !price) throw new BillingNotConfigured();
  const base = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const [known] = await forBilling(env, orgId, (tx) =>
    tx.query<{ customer: string | null }>("SELECT stripe_customer_id AS customer FROM company_plan WHERE org_id = $1", [orgId]),
  );
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: `${base}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/billing/cancelled`,
    client_reference_id: orgId,
    allow_promotion_codes: "true",
  });
  // One Stripe customer per company, however often it upgrades.
  if (known?.customer) body.set("customer", known.customer);
  const session = (await stripePost(secret, "checkout/sessions", body)) as unknown as CheckoutSession;
  if (!session.id || !session.url) throw new Error("Stripe did not return a checkout URL.");
  // Record the session BEFORE answering, so a fast webhook always finds the
  // company. The webhook reads this row; it never reads client_reference_id.
  await forBilling(env, orgId, (tx) =>
    tx.query(
      `INSERT INTO stripe_checkout_session (session_id, org_id, plan) VALUES ($1, $2, $3)
       ON CONFLICT (session_id) DO NOTHING`,
      [session.id, orgId, plan],
    ),
  );
  return session.url;
}

// ---- Stripe webhook.

interface StripeObject {
  id?: string;
  customer?: string | { id?: string };
  subscription?: string;
  status?: string;
  payment_status?: string;
  items?: { data?: { price?: { id?: string } }[] };
}

interface StripeEvent {
  id?: string;
  type?: string;
  created?: number;
  data?: { object?: StripeObject };
}

const customerIdOf = (o: StripeObject | undefined): string | null => {
  if (!o) return null;
  if (typeof o.customer === "string") return o.customer;
  return o.customer?.id ?? null;
};

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// Stripe's signature header: t=<unix seconds>,v1=<hex HMAC>[,v1=...].
async function verifySignature(raw: string, header: string | null, secret: string, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!header) return false;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [name, value] = part.trim().split("=", 2);
    if (name === "t" && /^\d+$/.test(value)) timestamp = Number(value);
    if (name === "v1" && /^[0-9a-f]{64}$/i.test(value)) signatures.push(value.toLowerCase());
  }
  if (timestamp === null || Math.abs(now - timestamp) > 5 * 60 || !signatures.length) return false;
  const expected = hex(await hmac(secret, `${timestamp}.${raw}`));
  return signatures.some((sig) => {
    const bytes = Uint8Array.from(sig.match(/../g)!.map((h) => parseInt(h, 16)));
    return equalBytes(bytes, Uint8Array.from(expected.match(/../g)!.map((h) => parseInt(h, 16))));
  });
}

function planFromEvent(env: Pick<Env, "STRIPE_PRICE_PRO" | "STRIPE_PRICE_TEAM">, object: StripeObject | undefined): Plan | null {
  const price = object?.items?.data?.[0]?.price?.id;
  if (!price) return null;
  if (price === env.STRIPE_PRICE_PRO) return "pro";
  if (price === env.STRIPE_PRICE_TEAM) return "team";
  return null;
}

// One event, one transaction. The event row makes a redelivery a no-op, and
// the last_event_created_at comparison stops an older event undoing a newer
// one. The INSERT ... WHERE lets Postgres decide both cases atomically.
async function recordEvent(tx: Tx, event: { id: string; type: string; created: number }, orgId: string): Promise<boolean> {
  const rows = await tx.query(
    `INSERT INTO stripe_event (event_id, org_id, event_type, created_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
    [event.id, orgId, event.type, event.created],
  );
  return rows.length > 0;
}

async function applyPlan(
  tx: Tx,
  orgId: string,
  plan: Plan,
  created: number,
  customerId: string | null,
  subscriptionId: string | null,
): Promise<boolean> {
  const changed = await tx.query(
    `INSERT INTO company_plan (org_id, plan, stripe_customer_id, stripe_subscription_id, last_event_created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (org_id) DO UPDATE
       SET plan = EXCLUDED.plan,
           stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, company_plan.stripe_customer_id),
           stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, company_plan.stripe_subscription_id),
           last_event_created_at = EXCLUDED.last_event_created_at,
           updated_at = now()
       WHERE company_plan.last_event_created_at IS NULL OR company_plan.last_event_created_at <= EXCLUDED.last_event_created_at
     RETURNING org_id`,
    [orgId, plan, customerId, subscriptionId, created],
  );
  if (customerId) {
    await tx.query(
      `INSERT INTO stripe_customer_company (customer_id, org_id) VALUES ($1, $2)
       ON CONFLICT (customer_id) DO NOTHING`,
      [customerId, orgId],
    );
  }
  return changed.length > 0; // false: a newer event was already applied
}

// An upgrade from Pro to Team is a new subscription, so the old one must end
// or the company pays twice. Stripe refunds the unused part as a credit
// (prorate). A failure is logged with its ID, to be cancelled by hand.
async function cancelSubscription(secret: string, subscriptionId: string): Promise<void> {
  try {
    const response = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}?prorate=true`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${secret}` },
    });
    if (!response.ok && response.status !== 404) throw new Error(`HTTP ${response.status}`);
  } catch (err) {
    console.error(JSON.stringify({ event: "billing.cancel_old_failed", subscription: subscriptionId, error: err instanceof Error ? err.message : "unknown" }));
  }
}

const currentSubscription = async (tx: Tx, orgId: string): Promise<string | null> =>
  (await tx.query<{ id: string | null }>("SELECT stripe_subscription_id AS id FROM company_plan WHERE org_id = $1 FOR UPDATE", [orgId]))[0]?.id ?? null;

export type WebhookOutcome = "applied" | "duplicate" | "stale" | "ignored";

export async function handleStripeWebhook(env: Pick<Env, "HYPERDRIVE" | "CACHE" | "STRIPE_SECRET_KEY" | "STRIPE_WEBHOOK_SECRET" | "STRIPE_PRICE_PRO" | "STRIPE_PRICE_TEAM">, request: Request): Promise<Response> {
  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return new Response("Stripe webhook is not configured.", { status: 503 });
  const raw = await request.text();
  if (!(await verifySignature(raw, request.headers.get("stripe-signature"), secret))) {
    return new Response("Bad Stripe signature.", { status: 400 });
  }
  let event: StripeEvent;
  try {
    event = JSON.parse(raw) as StripeEvent;
  } catch {
    return new Response("Bad JSON.", { status: 400 });
  }
  if (!event.id || !event.type || typeof event.created !== "number" || !event.data?.object) {
    return new Response("Not a Stripe event.", { status: 400 });
  }
  const object = event.data.object;

  let outcome: WebhookOutcome | null = null;
  let orgId: string | null = null;
  let replaced: string | null = null;

  if ((event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") && object.id) {
    // "completed" can arrive before a slow payment method has paid; then the
    // plan waits for async_payment_succeeded.
    if (object.payment_status === "unpaid") return Response.json({ received: true, outcome: "ignored" });
    outcome = await withStripeSession(env, object.id, async (tx, mapping) => {
      orgId = mapping.orgId;
      if (!(await recordEvent(tx, { id: event.id!, type: event.type!, created: event.created! }, mapping.orgId))) return "duplicate" as const;
      // A completed checkout gets the plan recorded on the session WE created,
      // never a plan name from the event's metadata.
      const before = await currentSubscription(tx, mapping.orgId);
      const bought = typeof object.subscription === "string" ? object.subscription : null;
      if (!(await applyPlan(tx, mapping.orgId, mapping.plan, event.created!, customerIdOf(object), bought))) return "stale" as const;
      if (before && bought && before !== bought) replaced = before;
      return "applied" as const;
    });
  } else if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    const customerId = customerIdOf(object);
    const deleted = event.type === "customer.subscription.deleted";
    const status = object.status;
    const plan = deleted || status === "canceled" || status === "unpaid" || status === "incomplete_expired"
      ? "free"
      : status === "active" || status === "trialing"
        ? planFromEvent(env, object)
        : null;
    if (customerId) {
      outcome = await withStripeCustomer(env, customerId, async (tx, customerOrgId) => {
        orgId = customerOrgId;
        if (!(await recordEvent(tx, { id: event.id!, type: event.type!, created: event.created! }, customerOrgId))) return "duplicate" as const;
        if (!plan) return "ignored" as const;
        // Only the subscription the company is on now may change its plan:
        // ending the old Pro one after a move to Team must not undo Team.
        const current = await currentSubscription(tx, customerOrgId);
        if (current && current !== object.id) return "ignored" as const;
        return (await applyPlan(tx, customerOrgId, plan, event.created!, customerId, object.id ?? null)) ? "applied" as const : "stale" as const;
      });
    } else {
      outcome = "ignored";
    }
  } else {
    // Other event types are acknowledged so Stripe does not retry them.
    outcome = "ignored";
  }

  // Also on a duplicate: the first delivery may have failed right after saving.
  if (outcome && outcome !== "ignored" && orgId) await invalidatePlanCache(env, orgId);
  if (replaced && env.STRIPE_SECRET_KEY) await cancelSubscription(env.STRIPE_SECRET_KEY, replaced);
  console.log(JSON.stringify({ event: "billing.webhook", type: event.type, outcome: outcome ?? "unknown", org: orgId }));
  return Response.json({ received: true, outcome: outcome ?? "unknown" });
}

// ---- The browser's checkout route.

export async function handleBillingStart(
  env: Pick<Env, "AUTH_DB" | "HYPERDRIVE" | "CACHE" | "STRIPE_SECRET_KEY" | "STRIPE_PRICE_PRO" | "STRIPE_PRICE_TEAM" | "BETTER_AUTH_URL">,
  request: Request,
  signingKey: string,
): Promise<Response> {
  const url = new URL(request.url);
  const link = await verifyUpgradeLink(signingKey, url);
  if (!link) return new Response("This upgrade link is invalid or has expired. Ask an admin to start the upgrade again.", { status: 403 });
  const row = await env.AUTH_DB.prepare(`SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1`)
    .bind(link.orgId, link.userId)
    .first<{ role: string }>();
  if (!row || toRole(row.role) !== "admin") {
    return new Response("Only a company admin can start this upgrade.", { status: 403 });
  }
  if (link.plan === "free") return new Response("There is nothing to pay for on the Free plan.", { status: 400 });
  try {
    if (!isUpgrade(await planForCompany(env, link.orgId), link.plan)) {
      return new Response("Your company is already on this plan or a higher one. Nothing was charged.", { status: 409 });
    }
    const checkout = await createCheckoutSession(env, link.orgId, link.plan);
    return Response.redirect(checkout, 303);
  } catch (err) {
    if (err instanceof BillingNotConfigured) return new Response("Billing is not configured on this server yet.", { status: 503 });
    return new Response("Stripe could not be reached just now. Nothing was charged; try again in a moment.", { status: 502 });
  }
}

// ---- Small helpers used by the tools and the widget.

export function clientSupportsUrlElicitation(envelope: unknown): boolean {
  // Declared as capabilities.elicitation.url ({}). An empty `elicitation: {}`
  // means form mode only, so that client gets the link as text.
  const capabilities = (envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { url?: unknown } } | undefined;
  return Boolean(capabilities?.elicitation?.url);
}
