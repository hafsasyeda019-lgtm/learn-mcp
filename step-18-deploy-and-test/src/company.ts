// Step 07: the company tools' logic: settings (Neon + a KV cache) and members
// (D1, Better Auth's tables).
//
// Every function takes the tenant context from the verified token. None takes
// a company or user ID from the model.
//
// Why members are written straight to Better Auth's D1 tables, not through its
// HTTP endpoints: those endpoints expect a signed-in BROWSER session (a
// cookie), and an MCP call carries an OAuth access token instead. So these
// functions check the caller's admin role themselves (from the tenant
// context, read fresh on every request) and write the same rows Better Auth's
// adapter would.
import { z } from "zod";
import type { Tx } from "./db";
import { tenantKey, toRole, type TenantContext } from "./tenant";

// ---- Settings

export const settingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("Three-letter currency code, e.g. PKR or USD."),
  fiscal_year_start: z.number().int().min(1).max(12).describe("Month the fiscal year starts, 1 (January) to 12 (December)."),
  // Step 16: a ceiling too, so no field is unbounded (test/input-limits.test.ts).
  sales_threshold: z.number().min(0).max(1_000_000_000).describe("Orders above this total are flagged as large orders."),
});
export type Settings = z.infer<typeof settingsSchema>;

// What a company with no settings row gets.
export const DEFAULT_SETTINGS: Settings = { currency: "PKR", fiscal_year_start: 7, sales_threshold: 0 };

// KV may be up to a minute stale across locations; settings change rarely,
// and we delete the entry on every update, so 5 minutes is fine.
const CACHE_TTL_SECONDS = 300;

export async function getSettings(
  ctx: TenantContext,
  kv: KVNamespace,
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
): Promise<{ settings: Settings; cached: boolean }> {
  const key = tenantKey(ctx, "settings");
  const hit = settingsSchema.safeParse(await kv.get(key, "json"));
  if (hit.success) return { settings: hit.data, cached: true };

  const rows = await run((tx) =>
    tx.query<Settings>(
      `SELECT currency, fiscal_year_start::int AS fiscal_year_start, sales_threshold::float8 AS sales_threshold
       FROM company_settings WHERE org_id = $1`,
      [ctx.orgId],
    ),
  );
  const settings = rows[0] ?? DEFAULT_SETTINGS;
  await kv.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, cached: false };
}

export async function updateSettings(
  ctx: TenantContext,
  kv: KVNamespace,
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
  changes: Partial<Settings>,
): Promise<Settings> {
  const current = (await getSettings(ctx, kv, run)).settings;
  const next = { ...current, ...changes };
  await run((tx) =>
    tx.query(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (org_id) DO UPDATE
         SET currency = EXCLUDED.currency, fiscal_year_start = EXCLUDED.fiscal_year_start,
             sales_threshold = EXCLUDED.sales_threshold, updated_at = now()`,
      [ctx.orgId, next.currency, next.fiscal_year_start, next.sales_threshold],
    ),
  );
  // Clear the cache AFTER the write commits, so the next read gets the new row.
  await kv.delete(tenantKey(ctx, "settings"));
  return next;
}

// ---- Companies and members (D1)

export const companySchema = z.object({
  name: z.string(),
  role: z.enum(["admin", "member"]),
  tier: z.enum(["shared", "enterprise"]),
  current: z.boolean().describe("True for the company this connection speaks for."),
});

export async function listMyCompanies(db: D1Database, ctx: TenantContext): Promise<z.infer<typeof companySchema>[]> {
  const { results } = await db
    .prepare(
      `SELECT o.id AS id, o.name AS name, m.role AS role, coalesce(t.tier, 'shared') AS tier
       FROM member m JOIN organization o ON o.id = m.organizationId
       LEFT JOIN tenant t ON t.org_id = o.id
       WHERE m.userId = ? ORDER BY o.name LIMIT 50`,
    )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string; tier: string }>();
  return results.map((r) => ({
    name: r.name,
    role: toRole(r.role),
    tier: r.tier === "enterprise" ? "enterprise" : "shared",
    current: r.id === ctx.orgId,
  }));
}

// A problem the admin can fix (already a member, can't remove yourself...).
export class MemberError extends Error {}

const INVITATION_DAYS = 3; // my change (step 18 defence): was 7

export async function inviteMember(
  db: D1Database,
  ctx: TenantContext,
  email: string,
  role: "admin" | "member",
): Promise<{ invitationId: string; expiresAt: string }> {
  const lower = email.toLowerCase();
  const existing = await db
    .prepare(`SELECT 1 FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ? LIMIT 1`)
    .bind(ctx.orgId, lower)
    .first();
  if (existing) throw new MemberError(`${email} is already a member of your company.`);

  const now = new Date();
  const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 86_400_000).toISOString();
  // One pending invitation per email: cancel any older one first.
  const invitationId = crypto.randomUUID();
  await db.batch([
    db
      .prepare(`UPDATE invitation SET status = 'canceled' WHERE organizationId = ? AND lower(email) = ? AND status = 'pending'`)
      .bind(ctx.orgId, lower),
    db
      .prepare(
        `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .bind(invitationId, ctx.orgId, lower, role, expiresAt, now.toISOString(), ctx.userId),
  ]);
  return { invitationId, expiresAt };
}

export async function removeMember(db: D1Database, ctx: TenantContext, email: string): Promise<{ name: string; email: string }> {
  const target = await db
    .prepare(
      `SELECT m.id AS memberId, m.userId AS userId, m.role AS role, u.name AS name, u.email AS email
       FROM member m JOIN "user" u ON u.id = m.userId
       WHERE m.organizationId = ? AND lower(u.email) = ? LIMIT 1`,
    )
    .bind(ctx.orgId, email.toLowerCase())
    .first<{ memberId: string; userId: string; role: string; name: string; email: string }>();
  // Same answer whether the person doesn't exist or is in another company.
  if (!target) throw new MemberError(`Nobody with the email ${email} is a member of your company.`);
  if (target.userId === ctx.userId) throw new MemberError("You can't remove yourself. Ask another admin to do it.");

  // Never leave a company with no admin.
  if (toRole(target.role) === "admin") {
    const admins = await db
      .prepare(`SELECT count(*) AS n FROM member WHERE organizationId = ? AND (role LIKE '%admin%' OR role LIKE '%owner%')`)
      .bind(ctx.orgId)
      .first<{ n: number }>();
    if ((admins?.n ?? 0) <= 1) throw new MemberError("That is the company's last admin, so they can't be removed.");
  }

  await db.prepare(`DELETE FROM member WHERE id = ? AND organizationId = ?`).bind(target.memberId, ctx.orgId).run();
  // Their tokens still exist, but tenant.ts checks membership on every
  // request, so their very next call is refused.
  return { name: target.name, email: target.email };
}
