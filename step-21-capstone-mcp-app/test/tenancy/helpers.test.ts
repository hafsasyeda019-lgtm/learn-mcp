// Unit tests for the tenant helpers and the tenant router (no database).
import { describe, expect, it } from "vitest";
import { tenantConnection, type TenantDatabases } from "../../src/db";
import { envelopeFor, tenantKey, tenantObjectName, userKey, type TenantContext } from "../../src/tenant";

const a: TenantContext = { orgId: "orgA", userId: "u1", role: "admin", tier: "shared", dbBinding: null, clientId: "c", requestId: "r1" };
const b: TenantContext = { ...a, orgId: "orgB" };

describe("tenant-scoped names", () => {
  it("start with the company, so two companies never share a key", () => {
    expect(tenantKey(a, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(b, "settings")).toBe("org:orgB:settings");
    expect(userKey(a, "draft")).toBe("org:orgA:user:u1:draft");
  });

  it("refuse a part containing ':' so a crafted part can't imitate another company", () => {
    expect(() => tenantKey(a, "x:org:orgB")).toThrow(/Invalid key part/);
    expect(() => tenantKey({ orgId: "orgA:org:orgB" }, "settings")).toThrow(/Invalid key part/);
    expect(() => tenantKey(a, "")).toThrow(/Invalid key part/);
  });

  it("name Durable Objects per user or per company", () => {
    expect(tenantObjectName(a)).toBe("org:orgA:user:u1");
    expect(tenantObjectName(a, "org")).toBe("org:orgA");
  });

  it("build the envelope background work will carry", () => {
    expect(envelopeFor(a)).toEqual({ orgId: "orgA", userId: "u1", requestId: "r1" });
  });
});

describe("tenant router", () => {
  const dbs = { HYPERDRIVE: { connectionString: "postgres://shared" } } as unknown as TenantDatabases;

  it("sends a shared company to the shared database", () => {
    expect(tenantConnection(dbs, { tier: "shared", dbBinding: null })).toBe("postgres://shared");
  });

  it("fails closed: Stockroom Inventory has no dedicated databases, so an enterprise company is refused, never sent to the shared one", () => {
    expect(() => tenantConnection(dbs, { tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE" })).toThrow();
    expect(() => tenantConnection(dbs, { tier: "enterprise", dbBinding: "HYPERDRIVE" })).toThrow();
    expect(() => tenantConnection(dbs, { tier: "enterprise", dbBinding: null })).toThrow();
  });
});
