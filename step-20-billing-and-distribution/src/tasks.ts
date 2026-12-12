// Step 14: the Tasks extension (io.modelcontextprotocol/tasks), backed by the
// step 13 Workflow.
//
// A TASK is a ticket for work that outlives one request:
//   1. The client calls a tool and says, in the request's _meta, that it
//      supports tasks. The server MAY answer with a task handle
//      (resultType "task", a taskId and a status) instead of the result.
//   2. The client polls tasks/get with the taskId. The answer carries the
//      status: working, input_required (with the questions to ask the user),
//      completed (with the tool's result), failed (with an error) or cancelled.
//   3. It answers questions with tasks/update, and can stop the work with
//      tasks/cancel.
// Spec: https://modelcontextprotocol.io/extensions/tasks/overview (the
// 2026-07-28 version: no tasks/list, so one caller can never list another's).
//
// How it maps onto what we already have:
//   taskId           = the Workflow instance ID = the run_id of the reports row
//   tasks/get        = the reports row (ours, in Neon, under row-level security)
//                      + the instance's status (Cloudflare's), as in step 13's
//                      get_report_status. Nothing is kept in the Worker's memory,
//                      so any copy of the Worker can answer for any task.
//   input_required   = the run waits in step.waitForEvent for the starter's yes
//   tasks/update     = instance.sendEvent(...) to that one run
//   tasks/cancel     = instance.terminate() + the stage "cancelled"
//
// Ownership: every tasks/* call first finds the run in the CALLER'S company
// (WHERE org_id + row-level security), then checks the caller may use it (the
// starter, or a company admin; only the starter may answer its question).
// Anything else gets the same "Task not found" as a task that never existed,
// so a guessed or leaked ID reveals nothing.
//
// The MCP SDK (2.4.0) has no Tasks runtime yet, but it lets a server register
// its own handlers for these method names with an explicit params schema, and
// passes a tool's resultType "task" through. That is all we need.
import { z } from "zod";
import {
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  CLIENT_CAPABILITIES_META_KEY,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { Tx } from "./db";
import {
  APPROVER_ROLE,
  CONFIRM_EVENT,
  findReport,
  reportText,
  setStage,
  statusText,
  toStatus,
  type ConfirmPayload,
  type ReportRow,
  type ReportStatus,
} from "./reports";
import type { TenantContext } from "./tenant";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
// Clients should wait this long between tasks/get calls. A report page takes
// about 2 seconds, so checking more often shows nothing new.
export const POLL_INTERVAL_MS = 3_000;
// The key of the one question a report task can ask. Unique over the task's
// lifetime, as the spec requires (a task asks it at most once).
export const CONFIRM_KEY = "confirm_report_size";

export const TASK_NOT_FOUND = "Failed to retrieve task: Task not found";

// The Task shapes from the spec (2026-07-28).
export type TaskStatus = "working" | "input_required" | "completed" | "cancelled" | "failed";
export interface Task {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
}
export type DetailedTask = Task & {
  inputRequests?: Record<string, { method: "elicitation/create"; params: Record<string, unknown> }>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

// Did the client say, on THIS request, that it supports tasks? The spec says
// a server must never hand a task to a client that didn't.
type Envelope = Partial<Record<typeof CLIENT_CAPABILITIES_META_KEY, { extensions?: Record<string, unknown> }>> | undefined;
export function clientSupportsTasks(envelope: Envelope): boolean {
  return Boolean(envelope?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[TASKS_EXTENSION]);
}

// The form the user sees when a range report covers more than a year. A
// standard elicitation (form mode), so the client shows it like any other.
export function confirmationRequest(row: Pick<ReportRow, "from_month" | "to_month" | "total_orders">, months: number) {
  return {
    method: "elicitation/create" as const,
    params: {
      mode: "form",
      message:
        `This sales report covers ${months} months (${row.from_month} to ${row.to_month})` +
        `${row.total_orders !== null ? `, ${row.total_orders} orders` : ""}. That is more than a year, so it takes longer. It counts as one of your company's sales reports for this month. Run it?`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Run this report", description: "Yes runs the report; no cancels it." },
        },
        required: ["confirm"],
      },
    },
  };
}

const monthsBetween = (from: string, to: string) =>
  (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;

// The tool result a finished report task carries: the same text and
// structuredContent get_report_status would give, so the model reads it the
// same way. A refused or expired run is a TOOL-level failure (isError), not a
// protocol failure, so the spec puts it under "completed".
function resultFor(s: ReportStatus): Record<string, unknown> {
  return {
    content: [{ type: "text", text: statusText(s) }],
    structuredContent: s,
    isError: s.stage === "refused" || s.stage === "expired",
  };
}

// The run's row + the instance's status, as one task.
export function toTask(row: ReportRow, workflow: { status: string; error?: { message: string } }, callerId: string): DetailedTask {
  const s = toStatus(row, workflow, callerId);
  const base: Task = {
    taskId: row.run_id,
    status: "working",
    createdAt: row.created_at,
    lastUpdatedAt: row.updated_at,
    // Our reports row keeps the run for good, so the task never expires.
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  switch (s.stage) {
    case "awaiting_confirmation":
      return {
        ...base,
        status: "input_required",
        statusMessage: "Waiting for you to confirm this long report.",
        inputRequests: { [CONFIRM_KEY]: confirmationRequest(row, monthsBetween(row.from_month, row.to_month)) },
      };
    case "awaiting_approval":
      // A year-end report (start_sales_report) waiting for an admin.
      return { ...base, statusMessage: `${s.report ? reportText(s.report)[0] + " " : ""}Waiting for a company admin's approval (approve_report).` };
    case "completed":
    case "published":
    case "refused":
    case "expired":
      return { ...base, status: "completed", statusMessage: s.stage === "completed" || s.stage === "published" ? "The report is ready." : (s.error ?? s.stage), result: resultFor(s) };
    case "failed":
      // The Workflow ran out of retries: a fault in running the call itself.
      return { ...base, status: "failed", statusMessage: s.error ?? "The report could not be built.", error: { code: ProtocolErrorCode.InternalError, message: s.error ?? "The report could not be built." } };
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: s.error ?? "The report was cancelled." };
    default:
      return { ...base, statusMessage: s.progress || "Working." };
  }
}

// ---- The three methods.

const taskIdParams = z.object({ taskId: z.string().min(1).max(100) });
const elicitAnswer = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.object({ confirm: z.boolean() }).partial().optional(),
});
const UUID = z.uuid();

export interface TaskDeps {
  tenant: TenantContext;
  // Same as buildServer's `run`: one transaction on the company's database.
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
  workflow: Workflow;
}

// The caller's run, if they may use it; otherwise the same "not found" for
// every reason (another company, another member's run, a made-up ID).
async function ownedRun(deps: TaskDeps, taskId: string, who: "starter" | "starter_or_admin"): Promise<ReportRow> {
  // A task ID that isn't even a UUID can't be one of ours.
  if (!UUID.safeParse(taskId).success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, TASK_NOT_FOUND);
  let row: ReportRow | undefined;
  try {
    row = await deps.run((tx) => findReport(tx, deps.tenant, taskId));
  } catch {
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database could not be reached just now. Try again in a moment.");
  }
  const allowed = row && (row.user_id === deps.tenant.userId || (who === "starter_or_admin" && deps.tenant.role === APPROVER_ROLE));
  if (!row || !allowed) throw new ProtocolError(ProtocolErrorCode.InvalidParams, TASK_NOT_FOUND);
  return row;
}

async function instanceStatus(workflow: Workflow, runId: string): Promise<{ status: string; error?: { message: string } }> {
  try {
    return await (await workflow.get(runId)).status();
  } catch {
    // Not found (for example, removed after its retention period): our own row still tells the story.
    return { status: "unknown" };
  }
}

export function attachTasks(server: McpServer, deps: TaskDeps): void {
  // Advertise the extension in server/discover.
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  // The spec: tasks/* from a client that did not declare the extension on
  // this request get -32021 (Missing Required Client Capability).
  const requireTasks = (ctx: { mcpReq: { envelope?: Envelope } }) => {
    if (!clientSupportsTasks(ctx.mcpReq.envelope)) {
      throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
    }
  };

  server.server.setRequestHandler("tasks/get", { params: taskIdParams }, async ({ taskId }, ctx) => {
    requireTasks(ctx);
    const row = await ownedRun(deps, taskId, "starter_or_admin");
    return { resultType: "complete", ...toTask(row, await instanceStatus(deps.workflow, row.run_id), deps.tenant.userId) };
  });

  server.server.setRequestHandler("tasks/update", { params: taskIdParams }, async ({ taskId }, ctx) => {
    requireTasks(ctx);
    // Only the person who started the task may answer its question.
    const row = await ownedRun(deps, taskId, "starter");
    // The spec: ignore answers to keys that aren't outstanding (never asked,
    // already answered, or the run moved on). The ack is still empty.
    // inputResponses (one answer per question key, each an elicitation
    // result { action, content? }) is a name the 2026-07-28 spec reserves on
    // every request, so the SDK lifts it out of params into ctx.mcpReq.
    const raw = (ctx.mcpReq.inputResponses ?? {})[CONFIRM_KEY];
    if (row.stage !== "awaiting_confirmation" || raw === undefined) return { resultType: "complete" };
    const answer = elicitAnswer.safeParse(raw);
    if (!answer.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer to ${CONFIRM_KEY} must be an elicitation result with content.confirm true or false.`);
    const confirmed = answer.data.action === "accept" && answer.data.content?.confirm === true;
    // To THIS run only, carrying who answered. The run re-checks, after it
    // wakes, that this is the starter and that they are still a member.
    const payload: ConfirmPayload = { userId: deps.tenant.userId, confirmed };
    try {
      await (await deps.workflow.get(row.run_id)).sendEvent({ type: CONFIRM_EVENT, payload });
    } catch {
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer could not be delivered just now. Send the same tasks/update again in a moment.");
    }
    return { resultType: "complete" };
  });

  server.server.setRequestHandler("tasks/cancel", { params: taskIdParams }, async ({ taskId }, ctx) => {
    requireTasks(ctx);
    const row = await ownedRun(deps, taskId, "starter_or_admin");
    await cancelRun(deps, row);
    return { resultType: "complete" };
  });
}

// Cancels a run: stops its Workflow instance, then records why. Shared by
// tasks/cancel and the cancel_sales_report fallback tool. A run that already
// ended is left as it is (the spec allows a task to finish before a cancel
// takes effect). Returns the run's stage afterwards.
export async function cancelRun(deps: TaskDeps, row: ReportRow): Promise<string> {
  if (["completed", "published", "refused", "expired", "failed", "cancelled"].includes(row.stage)) return row.stage;
  try {
    // terminate() stops the run for good: no further step runs.
    await (await deps.workflow.get(row.run_id)).terminate();
  } catch {
    // Already finished, or never started on Cloudflare's side: the stage below
    // still makes sure nothing is reported as running.
  }
  const reason = row.user_id === deps.tenant.userId ? "Cancelled by the person who started it." : "Cancelled by a company admin.";
  const stage = await deps.run((tx) => setStage(tx, deps.tenant.orgId, row.run_id, "cancelled", reason));
  // undefined: the run ended on its own just before the cancel landed.
  return stage ?? "finished";
}
