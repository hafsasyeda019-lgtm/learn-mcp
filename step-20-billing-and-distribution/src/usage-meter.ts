// Step 20: exact monthly usage, one Durable Object per company.
//
// Why a Durable Object and not Neon or KV: two calls arriving together must
// not both take the last free call. Requests to one object run one at a time,
// and this class awaits only its own storage between reading and writing the
// counters, so the limit is exact. KV can be a minute stale; a report run or
// an import is a small, short-lived counter that must not be.
//
// The name is org:<orgId>, built by tenantObjectName from the verified token.
// One company's usage never mixes with another's, and no tool input reaches
// the name.
import { DurableObject } from "cloudflare:workers";
import { meterOf, PLAN_LIMITS, type MeteredKind, type Plan } from "./plans";
import { tenantObjectName, type TenantContext } from "./tenant";

export interface Usage {
  period: string; // YYYY-MM, UTC
  calls: number;
  reports: number;
  imports: number;
}

export type MeterDenial =
  | { ok: false; reason: "calls" | "reports" | "imports" | "year_end"; plan: Plan; usage: Usage; limit: number }
  | { ok: true; plan: Plan; usage: Usage; kind: MeteredKind | null };

const record = (period: string): Usage => ({ period, calls: 0, reports: 0, imports: 0 });

export function periodOf(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 7);
}

// The message a limited tool returns. It names the plan, the limit and the
// reset, and says plainly that nothing ran.
export function limitMessage(denial: Exclude<MeterDenial, { ok: true }>, upgradeUrl?: string, showBilling = true): string {
  const what =
    denial.reason === "calls" ? `${denial.limit} tool calls` :
    denial.reason === "reports" ? `${denial.limit} sales reports` :
    denial.reason === "imports" ? `${denial.limit} bulk imports` :
    "year-end reports";
  // A listing that may not sell (SHOW_BILLING off) says nothing about upgrades.
  const ask = !showBilling ? "" : upgradeUrl
    ? ` An admin can upgrade the company's plan here: ${upgradeUrl}`
    : denial.plan === "team" ? "" : " Ask a company admin to upgrade the plan.";
  const included = denial.limit > 0;
  return (
    (included
      ? `Plan limit reached: the ${denial.plan} plan allows ${what} per month, and this company has used them all. The count starts again on the 1st (UTC). `
      : `Plan limit reached: the ${denial.plan} plan does not include ${denial.reason === "imports" ? "bulk imports" : "year-end reports"}. `) +
    `Nothing was run and no data was changed.${ask}`
  );
}

export class UsageMeter extends DurableObject<Env> {
  private async current(period: string): Promise<{ key: string; usage: Usage }> {
    const key = `usage:${period}`;
    const stored = await this.ctx.storage.get<Usage>(key);
    return { key, usage: stored?.period === period ? stored : record(period) };
  }

  // Reads the counters without changing them (get_my_plan).
  async read(plan: Plan, now: number = Date.now()): Promise<{ plan: Plan; usage: Usage; limits: (typeof PLAN_LIMITS)[Plan] }> {
    const { usage } = await this.current(periodOf(now));
    return { plan, usage, limits: PLAN_LIMITS[plan] };
  }

  // The plan guard: checks every limit and, only if the call may run, counts
  // ONE CALL. There is no await between the check and the save except this
  // object's own storage, so two simultaneous calls cannot both pass the last
  // slot. The report or import itself is counted by spend() below, when the
  // work really starts: a tool that first asks "are you sure?" is called
  // twice, and must not use up two imports.
  async checkAndCount(plan: Plan, tool: string, now: number = Date.now()): Promise<MeterDenial> {
    const { key, usage } = await this.current(periodOf(now));
    const limits = PLAN_LIMITS[plan];
    if (usage.calls >= limits.calls) return { ok: false, reason: "calls", plan, usage, limit: limits.calls };
    const result = this.checkKind(plan, tool, usage);
    if (!result.ok) return result;
    usage.calls += 1;
    await this.ctx.storage.put(key, usage);
    return result;
  }

  // Counts one report or import, just before it starts. It checks again:
  // another call may have taken the last one since the guard looked.
  async spend(plan: Plan, tool: string, now: number = Date.now()): Promise<MeterDenial> {
    const { key, usage } = await this.current(periodOf(now));
    const result = this.checkKind(plan, tool, usage);
    if (!result.ok) return result;
    if (result.kind === "report") usage.reports += 1;
    if (result.kind === "import") usage.imports += 1;
    await this.ctx.storage.put(key, usage);
    return result;
  }

  // Gives one back when the work could not be started after all.
  async refund(tool: string, now: number = Date.now()): Promise<void> {
    const { key, usage } = await this.current(periodOf(now));
    const kind = meterOf(tool);
    if (kind === "report") usage.reports = Math.max(usage.reports - 1, 0);
    if (kind === "import") usage.imports = Math.max(usage.imports - 1, 0);
    await this.ctx.storage.put(key, usage);
  }

  private checkKind(plan: Plan, tool: string, usage: Usage): MeterDenial {
    const limits = PLAN_LIMITS[plan];
    const kind = meterOf(tool);
    if (kind === "report") {
      if (!limits.yearEndReports && tool === "start_sales_report") return { ok: false, reason: "year_end", plan, usage, limit: 0 };
      if (usage.reports >= limits.reports) return { ok: false, reason: "reports", plan, usage, limit: limits.reports };
    }
    if (kind === "import") {
      if (limits.imports <= 0) return { ok: false, reason: "imports", plan, usage, limit: 0 };
      if (usage.imports >= limits.imports) return { ok: false, reason: "imports", plan, usage, limit: limits.imports };
    }
    return { ok: true, plan, usage, kind };
  }
}

// This company's meter. The name comes only from tenantObjectName, never from
// tool input.
export function usageMeterFor(env: Pick<Env, "USAGE_METER">, tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UsageMeter> {
  const ns = env.USAGE_METER as unknown as DurableObjectNamespace<UsageMeter>;
  return ns.get(ns.idFromName(tenantObjectName(tenant, "org")));
}
