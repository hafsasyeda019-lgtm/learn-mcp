// Step 16, risks 4 and 6 in SECURITY.md: a token must be made by us, for this
// /mcp, and still valid (401 otherwise), and each tool needs its own scope
// (403) plus the right role in the database.
//
// To prove the audience, issuer and expiry checks themselves (not just the
// signature check), the bad tokens below are signed with the server's OWN
// keys: only the one field under test is wrong.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAuth } from "../src/auth";
import { TOOL_SCOPES } from "../src/scopes";
import { addMember, authDb, BASE, callToolAs, connectUser, mcpRequest, readResult } from "./helpers";

async function emailOf(userId: string): Promise<string> {
  const row = await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string }>();
  return row!.email;
}

const decode = (token: string) => JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));

// Re-sign a real user's claims with one field changed.
async function resign(token: string, change: Record<string, unknown>): Promise<string> {
  const payload = { ...decode(token), ...change };
  const { token: signed } = await getAuth().api.signJWT({ body: { payload } });
  return signed;
}

const listTools = (token: string) => exports.default.fetch(mcpRequest(token, "tools/list"));

describe("tokens (401)", () => {
  it("accepts the untouched token, so the refusals below are about the one changed field", async () => {
    const user = await connectUser();
    expect((await listTools(await resign(user.token, {}))).status).toBe(200);
  });

  it("refuses a token made for another server (wrong audience)", async () => {
    const user = await connectUser();
    const forBilling = await resign(user.token, { aud: "https://billing.example.com/api" });
    expect((await listTools(forBilling)).status).toBe(401);
  });

  it("refuses a token from another issuer", async () => {
    const user = await connectUser();
    const otherIssuer = await resign(user.token, { iss: "https://evil.example.com" });
    expect((await listTools(otherIssuer)).status).toBe(401);
  });

  it("refuses an expired token", async () => {
    const user = await connectUser();
    const now = Math.floor(Date.now() / 1000);
    const expired = await resign(user.token, { iat: now - 7200, exp: now - 3600 });
    expect((await listTools(expired)).status).toBe(401);
  });

  it("refuses a token with no inventory:read, and names the scopes to ask for", async () => {
    const user = await connectUser({ scope: "openid profile email offline_access" });
    const response = await listTools(user.token);
    expect([401, 403]).toContain(response.status);
    expect(response.headers.get("WWW-Authenticate") ?? "").toContain("inventory:read");
  });
});

describe("scopes per tool (403)", () => {
  it("every tool the server lists has a scope in TOOL_SCOPES", async () => {
    const user = await connectUser();
    const reply = await readResult(await listTools(user.token));
    const names: string[] = reply.result.tools.map((t: { name: string }) => t.name);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(TOOL_SCOPES[name], `${name} has no scope`).toBeDefined();
  });

  it("a read-only token can read, but can't write", async () => {
    const user = await connectUser({ scope: "openid profile email offline_access inventory:read" });
    const read = await exports.default.fetch(mcpRequest(user.token, "tools/call", { name: "list_suppliers", arguments: {} }, "list_suppliers"));
    expect(read.status).toBe(200);

    const write = await exports.default.fetch(mcpRequest(user.token, "tools/call", { name: "record_stock_movement", arguments: { sku: "A4-500", kind: "issued", quantity: 1 } }, "record_stock_movement"));
    expect(write.status).toBe(403);
    const challenge = write.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain("inventory:write");
  });

  it("a token without inventory:admin can't reach an admin tool, even for the company's admin", async () => {
    // connectUser makes the user admin of their own company: the ROLE allows it, the SCOPE doesn't.
    const admin = await connectUser({ scope: "openid profile email offline_access inventory:read inventory:write" });
    const response = await exports.default.fetch(mcpRequest(admin.token, "tools/call", { name: "list_company_members", arguments: {} }, "list_company_members"));
    expect(response.status).toBe(403);
    expect(response.headers.get("WWW-Authenticate") ?? "").toContain("inventory:admin");
  });

  it("the scope alone isn't enough: staff with inventory:admin is still refused by the role check", async () => {
    const boss = await connectUser({ name: "Boss" });
    const worker = await connectUser({ name: "Worker" });
    await addMember(boss.orgId, worker.userId, "member");
    const asMember = await connectUser({ existingEmail: await emailOf(worker.userId), companyName: "Boss's company" });
    const result = await callToolAs(asMember.token, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/manager/i);
  });
});

describe("no token passthrough", () => {
  it("the user's token never appears in what a tool returns", async () => {
    const user = await connectUser();
    const result = await callToolAs(user.token, "list_my_companies", {});
    expect(JSON.stringify(result)).not.toContain(user.token);
  });

  it("the discovery document names this /mcp as the only resource", async () => {
    const meta = await (await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json<any>();
    expect(meta.resource).toBe(`${BASE}/mcp`);
  });
});
