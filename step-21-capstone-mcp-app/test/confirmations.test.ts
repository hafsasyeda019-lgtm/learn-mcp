// Risk 3 in SECURITY.md: every destructive or irreversible tool asks
// the person first, and the sealed confirmation (requestState, or the
// fallback's `confirmation` value) is refused when it is missing, changed,
// expired, for other arguments, or from another user or company.
import { exports } from "cloudflare:workers";
import { env } from "cloudflare:workers";
import { createRequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { hashArgs, type ConfirmPayload } from "../src/confirm";
import { addMember, authDb, callToolAs, callToolOnceAs, connectUser, mcpRequest, readResult, seedCompany, type Connected } from "./helpers";

const DESTRUCTIVE = ["remove_member", "cancel_purchase_order", "update_company_settings", "import_stock_count"];

async function emailOf(userId: string): Promise<string> {
  const row = await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string }>();
  return row!.email;
}
const isMember = async (orgId: string, userId: string) =>
  Boolean(await authDb().prepare(`SELECT 1 FROM member WHERE organizationId = ? AND userId = ?`).bind(orgId, userId).first());

// The sealed value from a fallback "Confirmation needed" answer.
const sealedFrom = (result: any): string => {
  const sealed = /confirmation: "([^"]+)"/.exec(result.content[0].text)?.[1];
  if (!sealed) throw new Error(`No confirmation in: ${result.content[0].text}`);
  return sealed;
};

// A tools/call from a client that declares elicitation (form mode).
const ELICITATION = { elicitation: {} };
async function callWithElicitation(token: string, name: string, args: Record<string, unknown>, retry?: { requestState: string; inputResponses: Record<string, unknown> }) {
  const response = await exports.default.fetch(mcpRequest(token, "tools/call", { name, arguments: args, ...retry }, name, ELICITATION));
  return readResult(response);
}

let admin: Connected; // admin of company A
let otherAdmin: Connected; // a second admin of company A
let outsider: Connected; // admin of company B
let target: Connected; // a member of A, the one we try to remove

beforeAll(async () => {
  admin = await connectUser({ name: "Admin A" });
  outsider = await connectUser({ name: "Admin B" });
  await seedCompany(admin.orgId);
  await seedCompany(outsider.orgId);
  const second = await connectUser({ name: "Second admin" });
  await addMember(admin.orgId, second.userId, "admin");
  otherAdmin = await connectUser({ existingEmail: await emailOf(second.userId), companyName: "Admin A's company" });
  target = await connectUser({ name: "Target" });
  await addMember(admin.orgId, target.userId, "member");
});

describe("every destructive tool asks first", () => {
  it("is marked destructive and takes a `confirmation` field, and so is every destructive tool", async () => {
    const reply = await readResult(await exports.default.fetch(mcpRequest(admin.token, "tools/list")));
    for (const name of DESTRUCTIVE) {
      const tool = reply.result.tools.find((t: any) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool.annotations?.destructiveHint, name).toBe(true);
      expect(Object.keys(tool.inputSchema.properties ?? {}), name).toContain("confirmation");
    }
    // The other way round: no destructive tool slips through without asking.
    const destructive = reply.result.tools.filter((t: any) => t.annotations?.destructiveHint).map((t: any) => t.name);
    expect(destructive.sort()).toEqual([...DESTRUCTIVE].sort());
  });

  it("the first call changes nothing and explains what will happen", async () => {
    const email = await emailOf(target.userId);
    const first = await callToolOnceAs(admin.token, "remove_member", { email });
    expect(first.content[0].text).toMatch(/^Confirmation needed\. Nothing has been changed yet\./);
    expect(first.content[0].text).toContain(email);
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });
});

describe("the two-call fallback (clients without elicitation)", () => {
  it("runs when the same arguments come back with the sealed value", async () => {
    const first = await callToolOnceAs(admin.token, "update_company_settings", { po_approval_limit: 40000 });
    const done = await callToolOnceAs(admin.token, "update_company_settings", { po_approval_limit: 40000, confirmation: sealedFrom(first) });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent.settings.po_approval_limit).toBe(40000);
  });

  it("refuses a confirmation for other arguments (yes to one change is not yes to another)", async () => {
    const first = await callToolOnceAs(admin.token, "update_company_settings", { po_approval_limit: 50001 });
    const swapped = await callToolOnceAs(admin.token, "update_company_settings", { po_approval_limit: 90000, confirmation: sealedFrom(first) });
    expect(swapped.isError).toBe(true);
    expect(swapped.content[0].text).toMatch(/doesn't match this call/);
  });

  it("refuses a confirmation made for another tool", async () => {
    const forSettings = sealedFrom(await callToolOnceAs(admin.token, "update_company_settings", { po_approval_limit: 60000 }));
    const reply = await callToolOnceAs(admin.token, "cancel_purchase_order", { po_ref: "PO-3", reason: "test", confirmation: forSettings });
    expect(reply.isError).toBe(true);
  });

  it("refuses a changed (tampered) confirmation", async () => {
    const sealed = sealedFrom(await callToolOnceAs(admin.token, "update_company_settings", { po_approval_limit: 70000 }));
    const [v, body, mac] = sealed.split(".");
    // Rewrite the readable body to claim other arguments, keep the old signature.
    const forged = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/")));
    forged.p.args = await hashArgs({ po_approval_limit: 80000 });
    const forgedBody = btoa(JSON.stringify(forged)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const reply = await callToolOnceAs(admin.token, "update_company_settings", { po_approval_limit: 80000, confirmation: `${v}.${forgedBody}.${mac}` });
    expect(reply.isError).toBe(true);
  });

  it("refuses a confirmation replayed by another user of the same company", async () => {
    const email = await emailOf(target.userId);
    const sealed = sealedFrom(await callToolOnceAs(admin.token, "remove_member", { email }));
    const reply = await callToolOnceAs(otherAdmin.token, "remove_member", { email, confirmation: sealed });
    expect(reply.isError).toBe(true);
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("refuses a confirmation replayed by a user from another company", async () => {
    const sealed = sealedFrom(await callToolOnceAs(admin.token, "update_company_settings", { po_approval_limit: 1 }));
    const reply = await callToolOnceAs(outsider.token, "update_company_settings", { po_approval_limit: 1, confirmation: sealed });
    expect(reply.isError).toBe(true);
    const bSettings = await callToolAs(outsider.token, "get_company_settings", {});
    expect(bSettings.structuredContent.settings.po_approval_limit).not.toBe(1);
  });

  it("refuses an expired confirmation", async () => {
    // Seal one exactly as the server does (same key and binding) but with a
    // one-second life, then wait it out.
    const shortLived = createRequestStateCodec<ConfirmPayload>({
      key: env.CONFIRM_STATE_KEY,
      ttlSeconds: 1,
      bind: () => `confirm\0${admin.orgId}\0${admin.userId}`,
    });
    const args = { po_ref: "PO-3", reason: "Not needed" };
    const sealed = await shortLived.mint({ tool: "cancel_purchase_order", args: await hashArgs(args) }, {} as ServerContext);
    await new Promise((r) => setTimeout(r, 2_100));
    const reply = await callToolOnceAs(admin.token, "cancel_purchase_order", { ...args, confirmation: sealed });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(/expired/);
  });

  it("refuses garbage", async () => {
    const reply = await callToolOnceAs(admin.token, "cancel_purchase_order", { po_ref: "PO-3", reason: "x", confirmation: "v1.not.real" });
    expect(reply.isError).toBe(true);
  });
});

describe("elicitation (clients that show a form)", () => {
  it("asks with a form and a sealed requestState, never for a password or token", async () => {
    const reply = await callWithElicitation(admin.token, "update_company_settings", { po_approval_limit: 20000 });
    expect(reply.result.resultType).toBe("input_required");
    expect(typeof reply.result.requestState).toBe("string");
    const form = reply.result.inputRequests.confirm;
    expect(form.method).toBe("elicitation/create");
    expect(form.params.message).toContain("type exactly: UPDATE");
    expect(JSON.stringify(form.params.requestedSchema)).not.toMatch(/password|token|card/i);
  });

  it("runs when the person types the right word", async () => {
    const ask = await callWithElicitation(admin.token, "update_company_settings", { po_approval_limit: 30000 });
    const done = await callWithElicitation(admin.token, "update_company_settings", { po_approval_limit: 30000 }, {
      requestState: ask.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { typed: "UPDATE" } } },
    });
    expect(done.result.isError).toBeFalsy();
    expect(done.result.structuredContent.settings.po_approval_limit).toBe(30000);
  });

  it("changes nothing when the person declines or types something else", async () => {
    const email = await emailOf(target.userId);
    const ask = await callWithElicitation(admin.token, "remove_member", { email });
    const declined = await callWithElicitation(admin.token, "remove_member", { email }, {
      requestState: ask.result.requestState,
      inputResponses: { confirm: { action: "decline" } },
    });
    expect(declined.result.isError).toBe(true);
    const wrong = await callWithElicitation(admin.token, "remove_member", { email }, {
      requestState: ask.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { typed: "yes" } } },
    });
    expect(wrong.result.isError).toBe(true);
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("refuses the state with other arguments", async () => {
    const ask = await callWithElicitation(admin.token, "update_company_settings", { po_approval_limit: 100000 });
    const swapped = await callWithElicitation(admin.token, "update_company_settings", { po_approval_limit: 110000 }, {
      requestState: ask.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { typed: "UPDATE" } } },
    });
    expect(swapped.result.isError).toBe(true);
  });

  it("refuses the state when another company's user sends it back (the SDK rejects it before the tool runs)", async () => {
    const ask = await callWithElicitation(admin.token, "update_company_settings", { po_approval_limit: 2 });
    const replay = await callWithElicitation(outsider.token, "update_company_settings", { po_approval_limit: 2 }, {
      requestState: ask.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { typed: "UPDATE" } } },
    });
    expect(replay.error?.code).toBe(-32602);
    expect(replay.error?.message).toMatch(/Invalid or expired requestState/);
  });

  it("removes the member only after a real confirmation", async () => {
    const email = await emailOf(target.userId);
    const ask = await callWithElicitation(admin.token, "remove_member", { email });
    const done = await callWithElicitation(admin.token, "remove_member", { email }, {
      requestState: ask.result.requestState,
      inputResponses: { confirm: { action: "accept", content: { typed: email } } },
    });
    expect(done.result.isError).toBeFalsy();
    expect(await isMember(admin.orgId, target.userId)).toBe(false);
  });
});
