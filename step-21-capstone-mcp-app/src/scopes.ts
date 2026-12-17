// Scopes per tool (book lesson 18.7, "What may each person do?").
//
// A scope is what the APP was allowed to do when the person clicked Allow.
// A role is what the PERSON may do in their company (staff or manager, from
// D1). Every tool needs both: the token must carry the tool's scope (checked
// here, by the MCP SDK, before the tool runs), AND the tool checks the role
// in the database. Two independent guards, so one mistake in either place
// does not open the door.
import { requireScopes, type ScopeChallengeHandler } from "@modelcontextprotocol/server";

import { INVENTORY_SCOPES, SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE } from "./scope-names";

export { INVENTORY_SCOPES, SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE };

// Every tool and the one scope it needs. A tool missing from this table
// can't be registered (scopesFor throws), so no tool slips in unchecked.
export const TOOL_SCOPES: Record<string, (typeof INVENTORY_SCOPES)[number]> = {
  // Read (staff and managers)
  list_products: SCOPE_READ,
  show_stock: SCOPE_READ,
  list_suppliers: SCOPE_READ,
  open_reorder_form: SCOPE_READ,
  get_purchase_order: SCOPE_READ,
  list_purchase_orders: SCOPE_READ,
  show_inventory_dashboard: SCOPE_READ,
  get_import_status: SCOPE_READ,
  list_my_companies: SCOPE_READ,
  get_company_settings: SCOPE_READ,
  // Write (staff and managers)
  record_stock_movement: SCOPE_WRITE,
  create_purchase_order: SCOPE_WRITE,
  confirm_delivery: SCOPE_WRITE,
  // Admin (the tool also checks the manager ROLE in the database)
  approve_purchase_order: SCOPE_ADMIN,
  cancel_purchase_order: SCOPE_ADMIN,
  add_product: SCOPE_ADMIN,
  update_product: SCOPE_ADMIN,
  add_supplier: SCOPE_ADMIN,
  import_stock_count: SCOPE_ADMIN,
  update_company_settings: SCOPE_ADMIN,
  list_company_members: SCOPE_ADMIN,
  invite_member: SCOPE_ADMIN,
  remove_member: SCOPE_ADMIN,
};

// If the scope is missing, the SDK answers HTTP 403 with
// WWW-Authenticate: Bearer error="insufficient_scope", scope="..." before the
// tool runs, so the app knows which scope to ask the person for (step-up).
export function scopesFor(tool: string): ScopeChallengeHandler {
  const scope = TOOL_SCOPES[tool];
  if (!scope) throw new Error(`No scope is set for the tool "${tool}". Add it to TOOL_SCOPES in scopes.ts.`);
  return requireScopes(scope);
}

// The token's "scope" claim is one space-separated string (RFC 9068).
export function scopesFromClaim(claim: unknown): string[] {
  return typeof claim === "string" ? claim.split(" ").filter(Boolean) : [];
}
