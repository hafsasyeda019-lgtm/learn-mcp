// Step 16: scopes per tool (book lesson 18.7, "What may each person do?").
//
// A scope is what the APP was allowed to do when the person clicked Allow.
// A role is what the PERSON may do in their company (admin or member, from D1).
// Every tool needs both: the token must carry the tool's scope (checked here,
// by the MCP SDK, before the tool runs), AND the tool checks the role in the
// database. Two independent guards (book lesson 18.4), so one mistake in
// either place does not open the door.
import { requireScopes, type ScopeChallengeHandler } from "@modelcontextprotocol/server";

import { SALES_SCOPES, SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE } from "./scope-names";

export { SALES_SCOPES, SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE };

// Every tool and the one scope it needs. The /mcp gate already demands
// sales:read for every call, so read tools add nothing beyond it.
// A tool missing from this table can't be registered (scopesFor throws), so a
// new tool can never slip in with no scope check.
export const TOOL_SCOPES: Record<string, (typeof SALES_SCOPES)[number]> = {
  // Read
  describe_schema: SCOPE_READ,
  answer_business_question: SCOPE_READ,
  compare_designs: SCOPE_READ,
  list_orders: SCOPE_READ,
  get_sales_summary: SCOPE_READ,
  show_dashboard: SCOPE_READ,
  open_order_form: SCOPE_READ,
  get_order: SCOPE_READ,
  view_draft: SCOPE_READ,
  list_my_companies: SCOPE_READ,
  get_company_settings: SCOPE_READ,
  search_sales_policy: SCOPE_READ,
  find_products: SCOPE_READ,
  get_company_playbook: SCOPE_READ,
  get_import_status: SCOPE_READ,
  list_recent_events: SCOPE_READ,
  get_report_status: SCOPE_READ,
  get_my_plan: SCOPE_READ,
  // Write
  create_order: SCOPE_WRITE,
  add_to_draft: SCOPE_WRITE,
  clear_draft: SCOPE_WRITE,
  submit_draft: SCOPE_WRITE,
  start_sales_report: SCOPE_WRITE,
  generate_sales_report: SCOPE_WRITE,
  confirm_sales_report: SCOPE_WRITE,
  cancel_sales_report: SCOPE_WRITE,
  // Admin (the tool also checks the admin ROLE in the database)
  list_company_members: SCOPE_ADMIN,
  update_company_settings: SCOPE_ADMIN,
  invite_member: SCOPE_ADMIN,
  remove_member: SCOPE_ADMIN,
  add_policy_document: SCOPE_ADMIN,
  update_company_playbook: SCOPE_ADMIN,
  bulk_import_orders: SCOPE_ADMIN,
  approve_report: SCOPE_ADMIN,
  upgrade_plan: SCOPE_ADMIN,
};

// The SDK's requireScopes only looks at authInfo.scopes (the token's scopes).
// If the scope is missing, the SDK answers HTTP 403 with
// WWW-Authenticate: Bearer error="insufficient_scope", scope="..." before the
// tool runs, so the app knows which scope to ask the person for (step-up).
// It knows nothing about roles: that stays our job, in each tool.
export function scopesFor(tool: string): ScopeChallengeHandler {
  const scope = TOOL_SCOPES[tool];
  if (!scope) throw new Error(`No scope is set for the tool "${tool}". Add it to TOOL_SCOPES in scopes.ts.`);
  return requireScopes(scope);
}

// The token's "scope" claim is one space-separated string (RFC 9068).
export function scopesFromClaim(claim: unknown): string[] {
  return typeof claim === "string" ? claim.split(" ").filter(Boolean) : [];
}
