// Step 16: the audit log, "who did what, for which company" (book lesson 18.16).
//
// One structured line per tool call, written to Workers Logs (the Worker's
// console, kept by Cloudflare and searchable in the dashboard):
//   company, user, app (OAuth client), tool, result, how long it took, and the
//   request id that ties it to the other log lines of the same request.
// Never the arguments, the result's content, a token or a secret: arguments
// hold customers' names, emails and order details, and a log is the wrong
// place for personal data. The tool name and result are enough to answer
// "who removed this member, and when?".
//
// It is wired in ONE place (auditTools in index.ts wraps server.registerTool),
// so a new tool is audited without anyone remembering to add it.
import type { TenantContext } from "./tenant";

export type AuditOutcome = "ok" | "error" | "input_required" | "threw";

export interface AuditEntry {
  audit: true; // makes audit lines easy to filter in Workers Logs
  at: string; // ISO time, UTC
  org: string;
  user: string;
  client: string;
  tool: string;
  outcome: AuditOutcome;
  ms: number;
  requestId: string;
}

export function auditEntry(tenant: TenantContext, tool: string, outcome: AuditOutcome, startedAt: number): AuditEntry {
  return {
    audit: true,
    at: new Date(startedAt).toISOString(),
    org: tenant.orgId,
    user: tenant.userId,
    client: tenant.clientId,
    tool,
    outcome,
    ms: Date.now() - startedAt,
    requestId: tenant.requestId,
  };
}

// What a tool's return value says about how the call ended.
export function outcomeOf(result: unknown): AuditOutcome {
  if (result && typeof result === "object") {
    const r = result as { isError?: boolean; resultType?: string; inputRequests?: unknown };
    if (r.resultType === "input_required" || r.inputRequests) return "input_required";
    if (r.isError) return "error";
  }
  return "ok";
}

export const writeAudit = (entry: AuditEntry): void => console.log(JSON.stringify(entry));
