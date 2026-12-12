// Step 20: the billing can't be tricked. Every webhook here is signed the way
// Stripe signs (HMAC over "<time>.<body>") with the test secret, and goes
// through the Worker's real /billing/webhook route. Calls to api.stripe.com
// are stubbed, so no test reaches Stripe. Rows go to the dev (main) branch.
import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createCheckoutSession, planForCompany, planGuard, planView, upgradeLink } from "../src/billing";
import { forTenant } from "../src/db";
import { prepareImport, processImportMessage, recordImport, type ImportMessage } from "../src/imports";
import { PLAN_LIMITS, type Plan } from "../src/plans";
import { limitMessage, periodOf, usageMeterFor, type Usage } from "../src/usage-meter";
import { addMember, authDb, BASE, callToolAs, callToolOnceAs, connectUser, mcpRequest, readResult, seedCompany, setPlan, sharedTenant, sqlAs, type Connected } from "./helpers";

let a: Connected; // admin of company A
let b: Connected; // admin of company B
let member: Connected; // a plain member of company A

beforeAll(async () => {
  a = await connectUser({ name: "Billing A" });
  b = await connectUser({ name: "Billing B" });
  await seedCompany(a.orgId);
  await seedCompany(b.orgId);
  const m = await connectUser({ name: "Billing member" });
  await addMember(a.orgId, m.userId, "member");
  const { email } = (await authDb().prepare(`SELECT email FROM user WHERE id = ?`).bind(m.userId).first<{ email: string }>())!;
  member = await connectUser({ existingEmail: email, companyName: "Billing A's company" });
});
afterEach(() => void vi.restoreAllMocks());

// ---- Helpers.

const uid = () => crypto.randomUUID().slice(0, 12);
const now = () => Math.floor(Date.now() / 1000);

// Stubs Stripe: POST checkout/sessions answers a new session, anything else {}.
function stubStripe() {
  const calls: { method: string; url: string; body: string }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.stripe.com/")) throw new Error(`Unexpected fetch: ${url}`);
    calls.push({ method: init?.method ?? "GET", url, body: String(init?.body ?? "") });
    const id = `cs_test_${uid()}`;
    return Response.json(url.endsWith("checkout/sessions") ? { id, url: `https://checkout.stripe.com/c/pay/${id}` } : {});
  });
  return calls;
}

// A Checkout session the server made for this company, as Stripe would name it.
async function checkoutFor(orgId: string, plan: "pro" | "team"): Promise<string> {
  stubStripe();
  const url = await createCheckoutSession(env, orgId, plan);
  vi.restoreAllMocks();
  return url.split("/").at(-1)!;
}

interface Evt { id: string; type: string; created: number; data: { object: Record<string, unknown> } }
async function sign(body: string, at = now(), secret: string = env.STRIPE_WEBHOOK_SECRET): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${at}.${body}`)));
  return `t=${at},v1=${[...mac].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}
const post = (body: string, signature: string) =>
  exports.default.fetch(new Request(`${BASE}/billing/webhook`, { method: "POST", body, headers: { "stripe-signature": signature } }));
async function send(event: Evt): Promise<string> {
  const body = JSON.stringify(event);
  const response = await post(body, await sign(body));
  expect(response.status).toBe(200);
  return (await response.json<{ outcome: string }>()).outcome;
}
const paid = (session: string, o: { customer: string; subscription: string; created?: number; metadata?: Record<string, string> }): Evt => ({
  id: `evt_${uid()}`,
  type: "checkout.session.completed",
  created: o.created ?? now(),
  data: { object: { id: session, customer: o.customer, subscription: o.subscription, payment_status: "paid", metadata: o.metadata ?? {} } },
});
const subscription = (type: "updated" | "deleted", o: { customer: string; id: string; created: number; plan?: "pro" | "team" }): Evt => ({
  id: `evt_${uid()}`,
  type: `customer.subscription.${type}`,
  created: o.created,
  data: { object: { id: o.id, customer: o.customer, status: type === "deleted" ? "canceled" : "active", items: { data: [{ price: { id: o.plan === "team" ? env.STRIPE_PRICE_TEAM : env.STRIPE_PRICE_PRO } }] } } },
});

// A fresh company that bought `plan` through a checkout, for the tests that cancel it.
async function buyer(name: string, plan: "pro" | "team" = "pro") {
  const c = await connectUser({ name });
  await seedCompany(c.orgId);
  await setPlan(c.orgId, "free");
  const customer = `cus_${uid()}`;
  const sub = `sub_${uid()}`;
  expect(await send(paid(await checkoutFor(c.orgId, plan), { customer, subscription: sub, created: now() - 100 }))).toBe("applied");
  return { c, customer, sub };
}

const setUsage = (orgId: string, usage: Partial<Usage>) =>
  runInDurableObject(usageMeterFor(env, { orgId, userId: "x" }), async (_i, state) => {
    const period = periodOf();
    await state.storage.put(`usage:${period}`, { period, calls: 0, reports: 0, imports: 0, ...usage });
  });
const usageOf = async (orgId: string) => (await usageMeterFor(env, { orgId, userId: "x" }).read("free")).usage;

// ---- The tests.

describe("who may upgrade", () => {
  it("a member who is not an admin is refused, and Stripe is never called", async () => {
    await setPlan(a.orgId, "free");
    const calls = stubStripe();
    const reply = await callToolOnceAs(member.token, "upgrade_plan", { plan: "pro" });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("403");
    expect((await callToolOnceAs(member.token, "get_my_plan", {})).structuredContent).toMatchObject({ is_admin: false, upgrade_url: null });
    expect(calls).toHaveLength(0);
  });

  it("the signed link is refused for a non-admin, when changed, and once expired", async () => {
    const calls = stubStripe();
    const open = (url: string) => exports.default.fetch(new Request(url, { redirect: "manual" }));
    expect((await open(await upgradeLink(BASE, env.CONFIRM_STATE_KEY, member, "pro"))).status).toBe(403);
    const good = await upgradeLink(BASE, env.CONFIRM_STATE_KEY, a, "pro");
    expect((await open(good.replace(a.orgId, b.orgId))).status).toBe(403);
    expect((await open(good.replace("plan=pro", "plan=team"))).status).toBe(403);
    expect((await open(good.replace(/exp=\d+/, `exp=${now() - 5}`))).status).toBe(403);
    expect(calls).toHaveLength(0);
    const ok = await open(good);
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
  });
});

describe("the webhook", () => {
  it("refuses a missing, wrong or old signature", async () => {
    const body = JSON.stringify(paid("cs_test_none", { customer: "cus_x", subscription: "sub_x" }));
    expect((await post(body, "")).status).toBe(400);
    expect((await post(body, await sign(body, now(), "whsec_wrong"))).status).toBe(400);
    expect((await post(body, await sign(body, now() - 3600))).status).toBe(400);
    expect((await post(body.replace("cus_x", "cus_y"), await sign(body))).status).toBe(400);
  });

  it("a session recorded for company A never changes company B, even when its metadata names B", async () => {
    await setPlan(a.orgId, "free");
    await setPlan(b.orgId, "free");
    const session = await checkoutFor(a.orgId, "pro");
    expect(await send(paid(session, { customer: `cus_${uid()}`, subscription: `sub_${uid()}`, metadata: { orgId: b.orgId, org_id: b.orgId, plan: "team" } }))).toBe("applied");
    expect(await planForCompany(env, a.orgId)).toBe("pro");
    expect(await planForCompany(env, b.orgId)).toBe("free");
  });

  it("a session this server never made changes nothing", async () => {
    expect(await send(paid(`cs_test_${uid()}`, { customer: "cus_none", subscription: "sub_none", metadata: { orgId: b.orgId } }))).toBe("unknown");
    expect(await planForCompany(env, b.orgId)).toBe("free");
  });

  it("a checkout that isn't paid yet doesn't change the plan", async () => {
    const event = paid(await checkoutFor(b.orgId, "pro"), { customer: `cus_${uid()}`, subscription: `sub_${uid()}` });
    event.data.object.payment_status = "unpaid";
    expect(await send(event)).toBe("ignored");
    expect(await planForCompany(env, b.orgId)).toBe("free");
  });

  it("the same event delivered twice changes the plan once", async () => {
    const { c, customer, sub } = await buyer("Twice");
    const event = subscription("updated", { customer, id: sub, created: now() - 50, plan: "team" });
    expect(await send(event)).toBe("applied");
    await setPlan(c.orgId, "pro"); // if the second delivery were applied, this would turn back into team
    expect(await send(event)).toBe("duplicate");
    expect(await planForCompany(env, c.orgId)).toBe("pro");
    const rows = await sqlAs("owner", `SELECT 1 FROM stripe_event WHERE event_id = $1`, [event.id]);
    expect(rows).toHaveLength(1);
  });

  it("an older event arriving after a newer one doesn't undo it", async () => {
    const { c, customer, sub } = await buyer("Late");
    expect(await send(subscription("deleted", { customer, id: sub, created: now() - 10 }))).toBe("applied");
    expect(await send(subscription("updated", { customer, id: sub, created: now() - 60, plan: "team" }))).toBe("stale");
    expect(await planForCompany(env, c.orgId)).toBe("free");
  });

  it("moving from Pro to Team ends the old subscription, and its end doesn't undo Team", async () => {
    const { c, customer, sub } = await buyer("Mover");
    const session = await checkoutFor(c.orgId, "team");
    const calls = stubStripe();
    expect(await send(paid(session, { customer, subscription: `sub_${uid()}`, created: now() - 20 }))).toBe("applied");
    expect(calls).toEqual([expect.objectContaining({ method: "DELETE", url: expect.stringContaining(sub) })]);
    expect(await send(subscription("deleted", { customer, id: sub, created: now() }))).toBe("ignored");
    expect(await planForCompany(env, c.orgId)).toBe("team");
  });
});

describe("limits", () => {
  it("twenty calls at once can't go past the limit", async () => {
    await setPlan(a.orgId, "free");
    await setUsage(a.orgId, { calls: PLAN_LIMITS.free.calls - 5 });
    const replies = await Promise.all(Array.from({ length: 20 }, () => callToolOnceAs(a.token, "list_company_members", {})));
    const refused = replies.filter((r) => r.isError && /^Plan limit reached/.test(r.content[0].text));
    expect(refused).toHaveLength(15);
    expect((await usageOf(a.orgId)).calls).toBe(PLAN_LIMITS.free.calls);
    // The admin's message has the way out; get_my_plan still answers.
    expect(refused[0].content[0].text).toContain("/billing/start?");
    expect((await callToolOnceAs(a.token, "get_my_plan", {})).structuredContent.remaining.calls).toBe(0);
  });

  it("twenty reports at once can't go past the report limit either", async () => {
    await setUsage(a.orgId, { reports: PLAN_LIMITS.free.reports - 3 });
    const meter = usageMeterFor(env, a);
    const results = await Promise.all(Array.from({ length: 20 }, () => meter.spend("free", "generate_sales_report")));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect((await usageOf(a.orgId)).reports).toBe(PLAN_LIMITS.free.reports);
  });

  it("one company's usage never counts against another's", async () => {
    await setUsage(a.orgId, { calls: PLAN_LIMITS.free.calls });
    await setUsage(b.orgId, {});
    await setPlan(b.orgId, "free");
    expect((await callToolOnceAs(a.token, "list_company_members", {})).isError).toBe(true);
    expect((await callToolOnceAs(b.token, "list_company_members", {})).isError).toBeFalsy();
    expect((await usageOf(b.orgId)).calls).toBe(1);
  });

  it("a new month starts from zero", async () => {
    const meter = usageMeterFor(env, a);
    const nextMonth = Date.now() + 32 * 24 * 3600 * 1000;
    expect((await meter.read("free", nextMonth)).usage.calls).toBe(0);
  });

  it("an import that asks for confirmation is counted once, when it starts", async () => {
    await setPlan(b.orgId, "pro");
    await setUsage(b.orgId, {});
    const csv = "order_date,customer,product,quantity\n2026-11-02,Saddar Stationers,Stapler,1";
    const first = await callToolOnceAs(b.token, "bulk_import_orders", { csv });
    expect(first.content[0].text).toMatch(/^Confirmation needed/);
    expect((await usageOf(b.orgId)).imports).toBe(0);
    expect((await callToolAs(b.token, "bulk_import_orders", { csv })).isError).toBeFalsy();
    expect((await usageOf(b.orgId)).imports).toBe(1);
  });

  it("Free includes no imports and no year-end reports, and says so before asking anything", async () => {
    await setPlan(b.orgId, "free");
    for (const [tool, args] of [["bulk_import_orders", { csv: "x" }], ["start_sales_report", { year: 2026 }]] as const) {
      const reply = await callToolOnceAs(b.token, tool, args);
      expect(reply.isError).toBe(true);
      expect(reply.content[0].text).toContain("does not include");
    }
  });
});

describe("asking before a cost, and upgrading from the chat", () => {
  const call = async (token: string, name: string, args: Record<string, unknown>, capabilities: Record<string, unknown>, retry: Record<string, unknown> = {}) =>
    (await readResult(await exports.default.fetch(mcpRequest(token, "tools/call", { name, arguments: args, ...retry }, name, capabilities)))).result;

  it("a year-end report first says how much of the month's limit it uses", async () => {
    await setPlan(b.orgId, "pro");
    await setUsage(b.orgId, { reports: 4 });
    const reply = await call(b.token, "start_sales_report", { year: 2026 }, { elicitation: {} });
    expect(reply.resultType).toBe("input_required");
    const [request] = Object.values(reply.inputRequests) as any[];
    expect(request.params.mode).toBe("form");
    expect(request.params.message).toContain("1 of your company's 250 sales reports");
    expect(request.params.message).toContain("4 used so far; 245 left after this one");
    expect((await usageOf(b.orgId)).reports).toBe(4); // asking costs nothing
  });

  it("opens Stripe with a URL-mode elicitation, and only the webhook changes the plan", async () => {
    await setPlan(b.orgId, "free");
    stubStripe();
    const url = { elicitation: { url: {} } };
    const first = await call(b.token, "upgrade_plan", { plan: "pro" }, url);
    expect(first.resultType).toBe("input_required");
    const request = first.inputRequests.checkout;
    expect(request.params).toMatchObject({ mode: "url", url: expect.stringMatching(/^https:\/\/checkout\.stripe\.com\//) });
    expect(request.params.requestedSchema).toBeUndefined(); // never a form for card details
    const answered = { requestState: first.requestState, inputResponses: { checkout: { action: "accept" } } };
    expect((await call(b.token, "upgrade_plan", { plan: "pro" }, url, answered)).content[0].text).toContain("has not confirmed a payment yet");
    expect(await planForCompany(env, b.orgId)).toBe("free");

    const session = request.params.url.split("/").at(-1);
    expect(await send(paid(session, { customer: `cus_${uid()}`, subscription: `sub_${uid()}` }))).toBe("applied");
    expect((await call(b.token, "upgrade_plan", { plan: "pro" }, url, answered)).content[0].text).toContain("now on the pro plan");
  });

  it("a client without URL elicitation gets the plain link", async () => {
    await setPlan(b.orgId, "free");
    stubStripe();
    const reply = await callToolOnceAs(b.token, "upgrade_plan", { plan: "team" });
    expect(reply.isError).toBeFalsy();
    expect(reply.content[0].text).toContain("https://checkout.stripe.com/");
  });
});

describe("a cancellation while work is queued", () => {
  it("stops a queued import before it writes a row", async () => {
    const { c, customer, sub } = await buyer("Cancel import");
    const prepared = prepareImport("order_date,customer,product,quantity\n2026-11-02,Saddar Stationers,Stapler,1");
    if (!prepared.ok) throw new Error(prepared.error);
    const importId = crypto.randomUUID();
    await forTenant(env, sharedTenant(c), (tx) => recordImport(tx, sharedTenant(c), importId, 1));
    const message: ImportMessage = { v: 1, importId, envelope: { orgId: c.orgId, userId: c.userId, requestId: crypto.randomUUID() }, rows: prepared.rows };

    expect(await send(subscription("deleted", { customer, id: sub, created: now() }))).toBe("applied");
    expect(await processImportMessage(env, message)).toBe("refused");
    expect(await sqlAs("owner", `SELECT 1 FROM import_rows WHERE org_id = $1 AND import_id = $2`, [c.orgId, importId])).toHaveLength(0);
    const [row] = await sqlAs<{ refused_reason: string }>("owner", `SELECT refused_reason FROM imports WHERE org_id = $1 AND import_id = $2`, [c.orgId, importId]);
    expect(row.refused_reason).toContain("plan is now Free");
  });

  it("stops a year-end report at its next step", async () => {
    const { c, customer, sub } = await buyer("Cancel report");
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      // The first read fails once, so the real one runs 5 seconds later:
      // time for the cancellation to land in between.
      await m.mockStepError({ name: "read-page-1" }, new Error("Neon asleep"), 1);
    });
    const started = await callToolAs(c.token, "start_sales_report", { year: 2026 });
    expect(started.isError).toBeFalsy();
    const [instance] = await wf.get();
    await instance.waitForStepResult({ name: "start" });
    expect(await send(subscription("deleted", { customer, id: sub, created: now() }))).toBe("applied");
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ outcome: "refused", reason: expect.stringContaining("plan is now Free") });
  });
});

describe("a listing that may not show plans (SHOW_BILLING off)", () => {
  it("keeps the limit but says nothing about upgrading", async () => {
    await setPlan(a.orgId, "free");
    await setUsage(a.orgId, { calls: PLAN_LIMITS.free.calls });
    const off = { ...env, SHOW_BILLING: "off" } as unknown as typeof env;
    const reply = await planGuard(off, sharedTenant(a), "list_company_members", env.CONFIRM_STATE_KEY);
    const text = (reply!.content[0] as { text: string }).text;
    expect(text).toMatch(/^Plan limit reached/);
    expect(text).not.toMatch(/upgrade|https?:/i);
  });
});

describe("the database itself", () => {
  it("company B can't read or change company A's plan, sessions or events", async () => {
    for (const table of ["company_plan", "stripe_checkout_session", "stripe_customer_company", "stripe_event"]) {
      expect(await sqlAs("owner", `SELECT 1 FROM ${table} WHERE org_id = $1`, [a.orgId]), table).not.toHaveLength(0);
      expect(await sqlAs("app", `SELECT 1 FROM ${table} WHERE org_id = $1`, [a.orgId], b.orgId), table).toHaveLength(0);
      expect(await sqlAs("app", `SELECT 1 FROM ${table}`), table).toHaveLength(0); // no company set: nothing
    }
    expect(await sqlAs("app", `UPDATE company_plan SET plan = 'team' WHERE org_id = $1 RETURNING 1`, [a.orgId], b.orgId)).toHaveLength(0);
  });

  it("the plan view and the messages agree with the plan table", async () => {
    const plans: Plan[] = ["free", "pro", "team"];
    for (const plan of plans) {
      await setPlan(a.orgId, plan);
      const view = await planView(env, sharedTenant(a), env.CONFIRM_STATE_KEY);
      expect(view.limits.calls).toBe(PLAN_LIMITS[plan].calls);
      expect(Boolean(view.upgrade_url)).toBe(plan !== "team");
      const text = limitMessage({ ok: false, reason: "calls", plan, usage: view.usage, limit: PLAN_LIMITS[plan].calls });
      expect(text).toContain(String(PLAN_LIMITS[plan].calls));
    }
  });
});
