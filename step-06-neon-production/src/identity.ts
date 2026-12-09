// Who is calling: turning a verified access token into an identity the tools
// can trust.
//
// The token (already checked for signature, issuer, audience and expiry by
// requireMcpAuth in index.ts) tells us the user (`sub`), the app (`azp`) and
// the company chosen at connect time (`org_id`). It does NOT tell us the role:
// we look that up in D1 on every request, so if an admin removes or demotes
// someone, it takes effect on their very next call, not when the token expires.
//
// Nothing here ever reads a company or user ID from a tool argument.
import type { JWTPayload } from "jose";

export type Role = "admin" | "member";

export interface Identity {
  userId: string;
  orgId: string;
  role: Role;
  // The app that holds the token, e.g. https://claude.ai/oauth/mcp-oauth-client-metadata
  clientId: string;
}

export type IdentityResult = { ok: true; identity: Identity } | { ok: false; reason: string };

// Better Auth's organization plugin also has an "owner" role. We give the
// creator "admin", but treat "owner" as admin too in case one appears.
function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

export async function resolveIdentity(db: D1Database, claims: JWTPayload): Promise<IdentityResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : undefined;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : undefined;
  const clientId = typeof claims.azp === "string" ? claims.azp : undefined;
  if (!userId || !clientId) return { ok: false, reason: "The access token has no user. Reconnect the server to sign in again." };
  if (!orgId) return { ok: false, reason: "The access token has no company. Reconnect the server and choose a company." };

  // Is this user still a member of this company, and with which role?
  const row = await db
    .prepare(`SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1`)
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (!row) return { ok: false, reason: "You are no longer a member of the company this connection was made for. Ask an admin, or reconnect and choose another company." };

  return { ok: true, identity: { userId, orgId, role: toRole(row.role), clientId } };
}

// Every KV key, cache entry and log field starts with the company, then the
// user, built from the verified identity: org:<orgId>:user:<userId>:
export const userKeyPrefix = (identity: Pick<Identity, "orgId" | "userId">) => `org:${identity.orgId}:user:${identity.userId}:`;
