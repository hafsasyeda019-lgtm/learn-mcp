// The database settings row-level security depends on (book lessons 19.8 to
// 19.10). If any of these changes, the policies may still exist but stop
// protecting anything.
import { describe, expect, it } from "vitest";
import { BUSINESS_TABLES, sqlAs } from "./helpers";

describe("the connector role", () => {
  it("has no BYPASSRLS, isn't a superuser and can't create roles or databases", async () => {
    const [role] = await sqlAs<any>("owner", `SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'stockroom_app'`);
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false });
  });

  it("is the role the Worker actually connects as", async () => {
    const [me] = await sqlAs<{ current_user: string }>("app", "SELECT current_user");
    expect(me.current_user).toBe("stockroom_app");
  });

  it("can't change the schema", async () => {
    await expect(sqlAs("app", "CREATE TABLE sneaky (id int)")).rejects.toThrow(/permission denied/);
    await expect(sqlAs("app", "ALTER TABLE products DISABLE ROW LEVEL SECURITY")).rejects.toThrow(/must be owner/);
  });
});

describe("row-level security", () => {
  it.each(BUSINESS_TABLES)("%s: enabled, forced, and its policy checks reads and writes", async (table) => {
    const [t] = await sqlAs<any>(
      "owner",
      `SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
              p.qual AS using_rule, p.with_check AS check_rule, p.roles
       FROM pg_class c
       LEFT JOIN pg_policies p ON p.schemaname = c.relnamespace::regnamespace::text AND p.tablename = c.relname
       WHERE c.oid = $1::regclass`,
      [table],
    );
    expect(t.enabled).toBe(true);
    expect(t.forced).toBe(true);
    expect(t.using_rule).toContain("current_setting('app.tenant_id'::text, true)");
    expect(t.check_rule).toContain("current_setting('app.tenant_id'::text, true)");
    expect(String(t.roles)).toContain("public"); // for all roles
  });

  it.each(BUSINESS_TABLES)("%s: neither role may TRUNCATE (row-level security doesn't apply to it)", async (table) => {
    const [p] = await sqlAs<any>(
      "owner",
      `SELECT has_table_privilege('stockroom_app', $1, 'TRUNCATE') AS app, has_table_privilege(current_user, $1, 'TRUNCATE') AS owner`,
      [table],
    );
    expect(p).toEqual({ app: false, owner: false });
  });

  it("the connector can reach no SECURITY DEFINER function, unsafe view or materialized view", async () => {
    const [found] = await sqlAs<{ n: number }>(
      "owner",
      `SELECT
         (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname IN ('public', 'staging') AND p.prosecdef
             AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE'))
       + (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'v'
             AND NOT coalesce('security_invoker=true' = ANY(c.reloptions), false)
             AND has_table_privilege('stockroom_app', c.oid, 'SELECT'))
       + (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'm'
             AND has_table_privilege('stockroom_app', c.oid, 'SELECT'))
       AS n`,
    );
    expect(Number(found.n)).toBe(0);
  });
});
