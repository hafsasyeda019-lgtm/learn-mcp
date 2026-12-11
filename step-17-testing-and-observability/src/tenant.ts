// Step 07: the tenant module. ONE tenant context per request, and the helpers
// every later step uses to put the company into names and messages.
//
// The tenant context is { orgId, userId, role, tier }:
//   orgId   the company, from the verified token's org_id claim. The user
//           chose it on the company page when they connected, so a token
//           speaks for one company for its whole life. No tool can change it.
//   userId  the user, from the token's sub claim.
//   role    read FRESH from D1's member table on every request, so a removed
//           member or a demoted admin loses access on their very next call,
//           not when the token runs out (book lesson 18.14).
//   tier    "shared" or "enterprise", from D1's tenant table (migration
//           0002). It tells the tenant router (db.ts) which database to use.
//
// Membership decides WHICH company's data a call may touch; the role decides
// WHAT the call may do there. Nothing here reads a company or user ID from a
// tool argument.
import type { JWTPayload } from "jose";
import { currentTrace, type TraceRef } from "./telemetry";

export type Role = "admin" | "member";
export type Tier = "shared" | "enterprise";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  // The Hyperdrive binding for a dedicated database, or null for the shared one.
  dbBinding: string | null;
  // The app holding the token, e.g. Claude's or ChatGPT's client metadata URL.
  clientId: string;
  // One id per request, carried into logs and (later) background work.
  requestId: string;
}

export type TenantResult = { ok: true; tenant: TenantContext } | { ok: false; reason: string };

// Better Auth's organization plugin also has an "owner" role; treat it as admin.
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

export async function resolveTenant(db: D1Database, claims: JWTPayload): Promise<TenantResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : undefined;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : undefined;
  const clientId = typeof claims.azp === "string" ? claims.azp : undefined;
  if (!userId || !clientId) return { ok: false, reason: "The access token has no user. Reconnect the server to sign in again." };
  if (!orgId) return { ok: false, reason: "The access token has no company. Reconnect the server and choose a company." };

  // One query: is this user still a member, with which role, and which tier
  // is the company on? A company with no tenant row is on the shared tier.
  const row = await db
    .prepare(
      `SELECT m.role AS role, t.tier AS tier, t.db_binding AS dbBinding
       FROM member m LEFT JOIN tenant t ON t.org_id = m.organizationId
       WHERE m.organizationId = ? AND m.userId = ? LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{ role: string; tier: string | null; dbBinding: string | null }>();
  if (!row) {
    return { ok: false, reason: "You are no longer a member of the company this connection was made for. Ask an admin, or reconnect and choose another company." };
  }

  const tier: Tier = row.tier === "enterprise" ? "enterprise" : "shared";
  return {
    ok: true,
    tenant: {
      orgId,
      userId,
      role: toRole(row.role),
      tier,
      dbBinding: tier === "enterprise" ? row.dbBinding : null,
      clientId,
      requestId: crypto.randomUUID(),
    },
  };
}

// ---- Tenant-scoped names. Built only from the verified context, never from input.

// A part of a name may not contain ":" (the separator), so a crafted part can
// never make one company's key look like another's.
function safePart(part: string): string {
  if (!part || part.includes(":")) throw new Error(`Invalid key part: ${JSON.stringify(part)}`);
  return part;
}

// KV keys and cache entries: org:<orgId>:<parts...>
// e.g. tenantKey(ctx, "settings") -> "org:abc:settings"
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  return ["org", safePart(ctx.orgId), ...parts.map(safePart)].join(":");
}

// Per-user keys: org:<orgId>:user:<userId>:<parts...>
export function userKey(ctx: Pick<TenantContext, "orgId" | "userId">, ...parts: string[]): string {
  return tenantKey(ctx, "user", safePart(ctx.userId), ...parts);
}

// Durable Object names (step 11): per user, or per company with scope "org".
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "org" = "user"): string {
  return scope === "org" ? tenantKey(ctx) : userKey(ctx);
}

// What every queue message, Workflow run, task and event carries (steps 12 to
// 15). The handler re-checks the user's membership and role from these ids
// before it touches data, because the user may have been removed since.
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
  // Step 17: the span that started the work (src/telemetry.ts), so the
  // consumer's or Workflow's trace can link back to the tool call. Optional:
  // messages sent before step 17, or with tracing off, have none.
  trace?: TraceRef;
}

export function envelopeFor(ctx: TenantContext): TenantEnvelope {
  const trace = currentTrace();
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, ...(trace ? { trace } : {}) };
}

// Step 12: the re-check background work makes before it touches data. A
// queue message can be handled minutes after the request that sent it, and
// the user may have been removed or demoted since, so the role captured back
// then is never trusted. One D1 query, like resolveTenant, but from the
// envelope's ids instead of a token:
//   company  null if the company no longer exists (nothing may be written)
//   role     the user's role in it NOW, or null if they are no longer a member
// The tier comes with the company, so the work still reaches the right
// database to record WHY it stopped, even when the user is gone.
export interface EnvelopeCheck {
  company: { tier: Tier; dbBinding: string | null } | null;
  role: Role | null;
}

export async function recheckEnvelope(db: D1Database, envelope: TenantEnvelope): Promise<EnvelopeCheck> {
  const row = await db
    .prepare(
      `SELECT o.id AS orgId, m.role AS role, t.tier AS tier, t.db_binding AS dbBinding
       FROM organization o
       LEFT JOIN member m ON m.organizationId = o.id AND m.userId = ?
       LEFT JOIN tenant t ON t.org_id = o.id
       WHERE o.id = ? LIMIT 1`,
    )
    .bind(envelope.userId, envelope.orgId)
    .first<{ orgId: string; role: string | null; tier: string | null; dbBinding: string | null }>();
  if (!row) return { company: null, role: null };
  const tier: Tier = row.tier === "enterprise" ? "enterprise" : "shared";
  return {
    company: { tier, dbBinding: tier === "enterprise" ? row.dbBinding : null },
    role: row.role === null ? null : toRole(row.role),
  };
}

// The tenant context background work runs under: the envelope's company and
// user, with the role and tier from the re-check above (never from the message).
export function backgroundTenant(envelope: TenantEnvelope, check: EnvelopeCheck & { company: NonNullable<EnvelopeCheck["company"]> }, clientId: string): TenantContext {
  return {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: check.role ?? "member",
    tier: check.company.tier,
    dbBinding: check.company.dbBinding,
    clientId,
    requestId: envelope.requestId,
  };
}
