// Step 04's sign-in and isolation tests: no token means 401 with discovery
// info, one user can never see another user's notes, a member can't use the
// admin tool, and removing someone from a company takes effect on their very
// next call. Every user here gets a real token through the OAuth flow.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import * as helpers from "./helpers";
import { authDb, BASE, callToolAs, connectUser, mcpRequest } from "./helpers";

describe("the /mcp gate", () => {
  it("answers 401 without a token, pointing at the protected-resource metadata", async () => {
    const response = await exports.default.fetch(mcpRequest(undefined, "tools/list"));
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
    expect(challenge).toContain('scope="notes"');
  });

  it("answers 401 for a made-up token", async () => {
    const response = await exports.default.fetch(mcpRequest("not.a.real-token", "tools/list"));
    expect(response.status).toBe(401);
  });

  it("serves the discovery documents clients look for after the 401", async () => {
    const resource = await (await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json<any>();
    expect(resource.resource).toBe(`${BASE}/mcp`);
    expect(resource.authorization_servers).toEqual([`${BASE}/api/auth`]);

    const server = await (await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`)).json<any>();
    expect(server.issuer).toBe(`${BASE}/api/auth`);
    // Client ID Metadata Documents are the preferred way for apps to identify themselves.
    expect(server.client_id_metadata_document_supported).toBe(true);
    expect(server.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("issues tokens for this /mcp only, with the chosen company inside", async () => {
    const user = await connectUser();
    const claims = JSON.parse(atob(user.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    expect([claims.aud].flat()).toContain(`${BASE}/mcp`);
    expect(claims.org_id).toBe(user.orgId);
    expect(claims.scope.split(" ")).toContain("notes");
  });
});

describe("the company page", () => {
  it("is skipped for someone in only one company", async () => {
    await connectUser();
    expect(helpers.lastSawCompanyPage).toBe(false);
  });

  it("is shown to someone in two companies, and the token carries the one they chose", async () => {
    const boss = await connectUser({ name: "Boss" });
    const worker = await connectUser({ name: "Worker" });
    await addMember(boss.orgId, worker.userId, "member");
    const again = await connectUser({ existingEmail: await emailOf(worker.userId), companyName: "Boss's company" });
    expect(helpers.lastSawCompanyPage).toBe(true);
    expect(again.orgId).toBe(boss.orgId);
  });
});

describe("tenant isolation: one user's notes", () => {
  it(async () => {
    const ayesha = await connec"can't be listed, read or deleted by another user, even in the same company", tUser({ name: "Ayesha" });
    // Bilal joins Ayesha's company as a member, then connects for that company.
    const bilalOwn = await connectUser({ name: "Bilal" });
    await addMember(ayesha.orgId, bilalOwn.userId, "member");
    const bilalEmail = await emailOf(bilalOwn.userId);
    const bilal = await connectUser({ existingEmail: bilalEmail, companyName: "Ayesha's company" });
    expect(bilal.orgId).toBe(ayesha.orgId);

    const note = (await callToolAs(ayesha.token, "create_note", { title: "Karachi Foods pricing", body: "Quoted 5% off" }))
      .structuredContent;

    // Ayesha sees her note; Bilal, in the same company, sees nothing.
    expect((await callToolAs(ayesha.token, "list_notes", {})).structuredContent.notes.map((n: any) => n.id)).toContain(note.id);
    expect((await callToolAs(bilal.token, "list_notes", {})).structuredContent.notes).toEqual([]);

    // Knowing the ID doesn't help: get and delete answer "no such note".
    const get = await callToolAs(bilal.token, "get_note", { id: note.id });
    expect(get.isError).toBe(true);
    const del = await callToolAs(bilal.token, "delete_note", { id: note.id });
    expect(del.isError).toBe(true);
    // ...and Ayesha's note is still there.
    expect((await callToolAs(ayesha.token, "get_note", { id: note.id })).structuredContent.title).toBe("Karachi Foods pricing");
  });

  it("stores notes under org:<orgId>:user:<userId>:note:<id> in KV", async () => {
    const user = await connectUser();
    const note = (await callToolAs(user.token, "create_note", { title: "Key check", body: "x" })).structuredContent;
    const { env } = await import("cloudflare:workers");
    expect(await env.NOTES.get(`org:${user.orgId}:user:${user.userId}:note:${note.id}`)).not.toBeNull();
  });
});

describe("roles", () => {
  it("lets an admin list the company's members", async () => {
    const admin = await connectUser({ name: "Admin Person" });
    const result = await callToolAs(admin.token, "list_company_members", {});
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.members).toEqual([expect.objectContaining({ name: "Admin Person", role: "admin" })]);
  });

  it("refuses list_company_members for a member with a clear 403-style error", async () => {
    const admin = await connectUser({ name: "Owner" });
    const other = await connectUser({ name: "Staff" });
    await addMember(admin.orgId, other.userId, "member");
    const member = await connectUser({ existingEmail: await emailOf(other.userId), companyName: "Owner's company" });

    const result = await callToolAs(member.token, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^403 Forbidden: only company admins/);
  });

  it("reads the role fresh on every call, so a demotion takes effect at once", async () => {
    const admin = await connectUser({ name: "Soon Demoted" });
    expect((await callToolAs(admin.token, "list_company_members", {})).isError).toBeUndefined();
    await authDb().prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`).bind(admin.orgId, admin.userId).run();
    // Same token, next call: now refused.
    expect((await callToolAs(admin.token, "list_company_members", {})).isError).toBe(true);
  });

  it("refuses every call (403) once the user is removed from the company", async () => {
    const user = await connectUser();
    await authDb().prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(user.orgId, user.userId).run();
    const response = await exports.default.fetch(mcpRequest(user.token, "tools/list"));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
  });
});

// ---- setup helpers that act like a company admin adding someone.

async function addMember(orgId: string, userId: string, role: "admin" | "member") {
  await authDb()
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

async function emailOf(userId: string): Promise<string> {
  const row = await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string }>();
  return row!.email;
}
