// Step 16: the three sales scopes. Kept in a file with no imports, because
// auth-options.ts (which Better Auth's CLI loads) needs them too.
export const SCOPE_READ = "sales:read"; // look at the company's sales data
export const SCOPE_WRITE = "sales:write"; // create or change orders, drafts and reports
export const SCOPE_ADMIN = "sales:admin"; // run the company: members, settings, imports, approvals

export const SALES_SCOPES = [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN] as const;
