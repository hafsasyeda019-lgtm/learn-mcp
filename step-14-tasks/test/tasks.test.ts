// Step 14: sales reports as MCP TASKS (io.modelcontextprotocol/tasks).
//
// The test plays a client that supports Tasks: it declares the extension in
// each request's _meta, gets a task handle from generate_sales_report, then
// polls tasks/get, answers with tasks/update and stops with tasks/cancel,
// exactly as the spec's message flow shows. The Workflow runs for real in the
// local Workers runtime, against the step-14-dev Neon branch; the plugin's
// introspector skips the 2-second pauses or makes a wait time out.
//
// 1. Capability: the extension is advertised; a task goes ONLY to a client
//    that declared support; tasks/* from any other client get -32021.
// 2. The lifecycle: working (with real progress) -> completed, with the report
//    as the task's result; a long range asks first (input_required), and the
//    answer comes back through tasks/update.
// 3. Cancellation terminates the Workflow run.
// 4. Authority at run time: the starter is removed while the task waits for
//    their answer, and the task is cancelled instead of continuing.
// 5. Tenant isolation: another company's task ID is refused by tasks/get,
//    tasks/update and tasks/cancel, exactly like a made-up ID.
import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { REMOVED_WHILE_WAITING } from "../src/report-workflow";
import { CONFIRM_EVENT } from "../src/reports";
import { CONFIRM_KEY, TASK_NOT_FOUND, TASKS_EXTENSION } from "../src/tasks";
import { addMember, authDb, callToolAs, connectUser, makeEnterprise, mcpRequest, readResult, seedCompany, sqlAs, type Connected } from "./helpers";

const WITH_TASKS = { extensions: { [TASKS_EXTENSION]: {} } };
const PAUSES = Array.from({ length: 10 }, (_, i) => ({ name: `pause-after-page-${i + 1}` }));
type Introspector = Awaited<ReturnType<typeof introspectWorkflow>>;

// One JSON-RPC call; returns the whole reply ({ result } or { error }).
async function rpc(token: string, method: string, params: Record<string, unknown>, opts: { tasks?: boolean; name?: string } = {}): Promise<any> {
  const response = await exports.default.fetch(mcpRequest(token, method, params, opts.name, opts.tasks === false ? {} : WITH_TASKS));
  return readResult(response);
}
const tasksGet = (c: Connected, taskId: string, tasks = true) => rpc(c.token, "tasks/get", { taskId }, { tasks, name: taskId });
const tasksCancel = (c: Connected, taskId: string) => rpc(c.token, "tasks/cancel", { taskId }, { name: taskId });
const tasksUpdate = (c: Connected, taskId: string, inputResponses: Record<string, unknown>) =>
  rpc(c.token, "tasks/update", { taskId, inputResponses }, { name: taskId });

// Starts a report the way a Tasks client does, and returns the handle.
async function startTask(c: Connected, from_month: string, to_month: string): Promise<any> {
  const reply = await rpc(c.token, "tools/call", { name: "generate_sales_report", arguments: { from_month, to_month } }, { name: "generate_sales_report" });
  expect(reply.error).toBeUndefined();
  return reply.result;
}

// Polls tasks/get (as a client would, but without waiting 3 seconds) until
// the task reaches one of the given statuses.
async function pollUntil(c: Connected, taskId: string, statuses: string[], seen: string[] = []): Promise<any> {
  for (let i = 0; i < 200; i++) {
    const reply = await tasksGet(c, taskId);
    expect(reply.error).toBeUndefined();
    if (reply.result.statusMessage) seen.push(reply.result.statusMessage);
    if (statuses.includes(reply.result.status)) return reply.result;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`task ${taskId} never reached ${statuses.join(" or ")}`);
}

const rowOf = async (orgId: string, runId: string) =>
  (await sqlAs<{ stage: string; outcome_reason: string | null; total_orders: number | null; orders_read: number; confirmed_at: string | null }>(
    "owner",
    `SELECT stage, outcome_reason, total_orders, orders_read, confirmed_at FROM reports WHERE org_id = $1 AND run_id = $2`,
    [orgId, runId],
  ))[0];

// Orders in a period, straight from the sales tables, to check the report.
async function ordersIn(orgId: string, fromDate: string, toDateExclusive: string) {
  const [row] = await sqlAs<{ n: number }>("owner", `SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date`, [
    orgId,
    fromDate,
    toDateExclusive,
  ]);
  return row.n;
}

let starter: Connected; // company A's owner (an admin)
let other: Connected; // company B (enterprise tier)
let doneTask: string; // a completed task of company A's owner, for the isolation tests

beforeAll(async () => {
  starter = await connectUser({ name: "Tasker A" });
  other = await connectUser({ name: "Tasker B" });
  await seedCompany(starter.orgId);
  await makeEnterprise(other.orgId);
  await seedCompany(other.orgId, true);
});

// A second user in company A, connected to company A.
async function memberOfA(role: "admin" | "member"): Promise<Connected> {
  const u = await connectUser({ name: `Tasker ${role}` });
  await addMember(starter.orgId, u.userId, role);
  const email = (await authDb().prepare(`SELECT email FROM user WHERE id = ?`).bind(u.userId).first<{ email: string }>())!.email;
  return connectUser({ existingEmail: email, companyName: "Tasker A's company" });
}

describe("1. capability negotiation", () => {
  it("server/discover advertises the Tasks extension (next to the Skills one)", async () => {
    const reply = await rpc(starter.token, "server/discover", {});
    expect(reply.result.capabilities.extensions).toHaveProperty([TASKS_EXTENSION]);
    expect(Object.keys(reply.result.capabilities.extensions).length).toBeGreaterThanOrEqual(2);
  });

  it("a client WITHOUT Tasks gets a normal answer with a run_id, and the fallback tools work", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps(PAUSES);
    });
    const reply = await callToolAs(starter.token, "generate_sales_report", { from_month: "2026-01", to_month: "2026-03" });
    expect(reply.isError).toBeFalsy();
    expect(reply.resultType).toBe("complete");
    expect(reply.taskId).toBeUndefined();
    const runId = reply.structuredContent.run_id;
    expect(reply.content[0].text).toContain("get_report_status");
    const [instance] = await wf.get();
    await instance.waitForStatus("complete");
    const s = (await callToolAs(starter.token, "get_report_status", { run_id: runId })).structuredContent;
    expect(s).toMatchObject({ kind: "range", stage: "completed", finished: true, progress_percent: 100 });
    expect(s.report.months.map((m: { month: string }) => m.month)).toEqual(["2026-01", "2026-02", "2026-03"]);
  });

  it("tasks/get from a client that did not declare Tasks is refused with -32021", async () => {
    const reply = await tasksGet(starter, crypto.randomUUID(), false);
    expect(reply.error.code).toBe(-32021);
  });
});

describe("2. the task lifecycle", () => {
  it("returns a task handle at once, shows real progress, and completes with the report as its result", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    // The pauses stay ON for this one, so the test can watch "working".
    const handle = await startTask(starter, "2026-01", "2026-12");
    expect(handle).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 3000 });
    expect(handle.taskId).toMatch(/^[0-9a-f-]{36}$/);
    doneTask = handle.taskId;

    // Durably created before the answer: tasks/get works straight away.
    const first = await tasksGet(starter, handle.taskId);
    expect(first.result).toMatchObject({ resultType: "complete", taskId: handle.taskId });

    const messages: string[] = [];
    const done = await pollUntil(starter, handle.taskId, ["completed", "failed", "cancelled"], messages);
    expect(done.status).toBe("completed");
    // Real progress from the Workflow's steps, not a jump from 0 to 100%.
    expect(messages.some((m) => /Reading orders: \d+ of \d+/.test(m))).toBe(true);

    // The result is what the tool would have returned: text + structuredContent.
    const expected = await ordersIn(starter.orgId, "2026-01-01", "2027-01-01");
    expect(done.result.isError).toBe(false);
    expect(done.result.content[0].text).toContain("completed");
    expect(done.result.structuredContent.report.orders).toBe(expected);
    expect(await rowOf(starter.orgId, handle.taskId)).toMatchObject({ stage: "completed", total_orders: expected, orders_read: expected });
    const [instance] = await wf.get();
    await instance.waitForStatus("complete");
  });

  it("a range over a year asks first (input_required); tasks/update with yes lets it finish", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps(PAUSES);
    });
    const handle = await startTask(starter, "2025-07", "2026-12"); // 18 months
    const asking = await pollUntil(starter, handle.taskId, ["input_required"]);
    const question = asking.inputRequests[CONFIRM_KEY];
    expect(question.method).toBe("elicitation/create");
    expect(question.params.mode).toBe("form");
    expect(question.params.message).toContain("18 months");
    expect(question.params.requestedSchema.required).toEqual(["confirm"]);

    // An answer to a key that was never asked is ignored (the spec), and the task keeps waiting.
    expect((await tasksUpdate(starter, handle.taskId, { not_a_question: { action: "accept" } })).result).toEqual(expect.objectContaining({ resultType: "complete" }));
    expect((await tasksGet(starter, handle.taskId)).result.status).toBe("input_required");

    const ack = await tasksUpdate(starter, handle.taskId, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } });
    expect(ack.error).toBeUndefined();
    const done = await pollUntil(starter, handle.taskId, ["completed", "cancelled", "failed"]);
    expect(done.status).toBe("completed");
    expect(done.result.structuredContent.report.months).toHaveLength(18);
    expect((await rowOf(starter.orgId, handle.taskId)).confirmed_at).not.toBeNull();
    const [instance] = await wf.get();
    await instance.waitForStatus("complete");
  });

  it("answering no cancels the task, and nothing is read", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    const handle = await startTask(starter, "2025-01", "2026-12"); // 24 months
    await pollUntil(starter, handle.taskId, ["input_required"]);
    await tasksUpdate(starter, handle.taskId, { [CONFIRM_KEY]: { action: "decline" } });
    const done = await pollUntil(starter, handle.taskId, ["cancelled", "completed"]);
    expect(done).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("not confirmed") });
    expect((await rowOf(starter.orgId, handle.taskId)).orders_read).toBe(0);
    const [instance] = await wf.get();
    await instance.waitForStatus("complete");
  });
});

describe("3. cancellation", () => {
  it("tasks/cancel terminates the Workflow run, and the task ends cancelled", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    // Pauses ON: the run is still reading when the cancel arrives.
    const handle = await startTask(starter, "2026-01", "2026-12");
    const [instance] = await wf.get();
    await instance.waitForStepResult({ name: "read-page-1" });

    const ack = await tasksCancel(starter, handle.taskId);
    expect(ack.result).toEqual(expect.objectContaining({ resultType: "complete" }));
    await instance.waitForStatus("terminated");
    expect((await (await env.SALES_REPORT.get(handle.taskId)).status()).status).toBe("terminated");

    const after = await tasksGet(starter, handle.taskId);
    expect(after.result).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("Cancelled") });
    expect(await rowOf(starter.orgId, handle.taskId)).toMatchObject({ stage: "cancelled" });
    // The report was never saved, and cancelling again changes nothing.
    expect((await tasksCancel(starter, handle.taskId)).error).toBeUndefined();
  });

  it("cancelling a finished task changes nothing (it stays completed)", async () => {
    await tasksCancel(starter, doneTask);
    expect((await tasksGet(starter, doneTask)).result.status).toBe("completed");
  });

  it("the cancel_sales_report fallback does the same for clients without Tasks", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    const started = await callToolAs(starter.token, "generate_sales_report", { from_month: "2026-01", to_month: "2026-12" });
    const runId = started.structuredContent.run_id;
    const [instance] = await wf.get();
    await instance.waitForStepResult({ name: "read-page-1" });
    const reply = await callToolAs(starter.token, "cancel_sales_report", { run_id: runId });
    expect(reply.structuredContent).toEqual({ run_id: runId, stage: "cancelled" });
    await instance.waitForStatus("terminated");
  });
});

describe("4. authority at run time", () => {
  it("the starter is removed while the task waits for their answer: the task is cancelled, not continued", async () => {
    const member = await memberOfA("member");
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps(PAUSES);
    });
    const handle = await startTask(member, "2025-01", "2026-06"); // 18 months
    await pollUntil(member, handle.taskId, ["input_required"]);

    // The member is removed from the company while the task waits...
    await authDb().prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(starter.orgId, member.userId).run();
    // ...so they can no longer even reach the server (403 at the gate).
    const blocked = await exports.default.fetch(mcpRequest(member.token, "tasks/update", { taskId: handle.taskId, inputResponses: {} }, handle.taskId, WITH_TASKS));
    expect(blocked.status).toBe(403);

    // A "yes" they sent just before their removal arrives now. The run
    // re-checks membership after it wakes, and cancels instead of reading.
    await (await env.SALES_REPORT.get(handle.taskId)).sendEvent({ type: CONFIRM_EVENT, payload: { userId: member.userId, confirmed: true } });
    const [instance] = await wf.get();
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ outcome: "cancelled", reason: REMOVED_WHILE_WAITING });
    expect(await rowOf(starter.orgId, handle.taskId)).toMatchObject({ stage: "cancelled", outcome_reason: REMOVED_WHILE_WAITING, orders_read: 0 });

    // A company admin can still see what happened, as a cancelled task.
    const seen = await tasksGet(starter, handle.taskId);
    expect(seen.result).toMatchObject({ status: "cancelled", statusMessage: REMOVED_WHILE_WAITING });
  });

  it("only the starter can answer the question; an admin of the same company can't", async () => {
    const member = await memberOfA("member");
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    const handle = await startTask(member, "2025-01", "2026-06");
    await pollUntil(member, handle.taskId, ["input_required"]);
    const reply = await tasksUpdate(starter, handle.taskId, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } });
    expect(reply.error).toMatchObject({ code: -32602, message: TASK_NOT_FOUND });
    expect((await tasksGet(member, handle.taskId)).result.status).toBe("input_required");
    await tasksCancel(member, handle.taskId);
    const [instance] = await wf.get();
    await instance.waitForStatus("terminated");
  });
});

describe("5. tenant isolation", () => {
  it("another company's task ID is refused by tasks/get, tasks/update and tasks/cancel, exactly like a made-up ID", async () => {
    const made_up = await tasksGet(other, crypto.randomUUID());
    expect(made_up.error).toEqual({ code: -32602, message: TASK_NOT_FOUND });

    const get = await tasksGet(other, doneTask);
    const update = await tasksUpdate(other, doneTask, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } });
    const cancel = await tasksCancel(other, doneTask);
    for (const reply of [get, update, cancel]) {
      expect(reply.result).toBeUndefined();
      expect(reply.error).toEqual(made_up.error); // reveals nothing
    }
    // And company A's task is untouched.
    expect((await tasksGet(starter, doneTask)).result.status).toBe("completed");
  });

  it("a plain member of the same company can't see or cancel a colleague's task; an admin can see it", async () => {
    const member = await memberOfA("member");
    expect((await tasksGet(member, doneTask)).error).toEqual({ code: -32602, message: TASK_NOT_FOUND });
    expect((await tasksCancel(member, doneTask)).error).toEqual({ code: -32602, message: TASK_NOT_FOUND });
    const admin = await memberOfA("admin");
    expect((await tasksGet(admin, doneTask)).result.status).toBe("completed");
  });

  it("an ID that isn't even a UUID is simply not found", async () => {
    expect((await tasksGet(starter, "../../etc/passwd")).error).toEqual({ code: -32602, message: TASK_NOT_FOUND });
  });

  it("an enterprise company's task runs in its own database", async () => {
    await using wf = await introspectWorkflow(env.SALES_REPORT);
    await wf.modifyAll(async (m) => {
      await m.disableSleeps(PAUSES);
    });
    const handle = await startTask(other, "2026-01", "2026-06");
    const done = await pollUntil(other, handle.taskId, ["completed", "failed"]);
    expect(done.status).toBe("completed");
    const inShared = await sqlAs("owner", `SELECT 1 FROM reports WHERE run_id = $1`, [handle.taskId]);
    expect(inShared).toEqual([]);
    const [instance] = await wf.get();
    await instance.waitForStatus("complete");
  });
});
