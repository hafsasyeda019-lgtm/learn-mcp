// Step 08: search by meaning. Unit tests for splitting and embedding, then the
// three tools end to end through the Worker (test embedder, step-14-dev branch).
import { beforeAll, describe, expect, it } from "vitest";
import { POLICY_SETS } from "../db/policies";
import { checkVectors, EMBEDDING_DIMENSIONS, testEmbedOne } from "../src/embeddings";
import { MAX_DOCUMENT_CHARS, splitIntoPassages } from "../src/policy-search";
import { addMember, authDb, callToolAs, connectUser, loadPolicies, rpcAs, seedCompany, sqlAs, type Connected } from "./helpers";

describe("splitting a document into passages", () => {
  it("makes one passage per numbered rule, with its line in the document", () => {
    const passages = splitIntoPassages(POLICY_SETS["company-a"][0].content);
    expect(passages.map((p) => p.line)).toEqual([3, 4, 5, 6, 7]);
    expect(passages[2].content).toBe("A new customer's first order may get at most 10% off.");
  });

  it("refuses a document with no rules, too many rules, or too many characters", () => {
    expect(() => splitIntoPassages("Just a paragraph of text.")).toThrow(/no numbered rules/);
    expect(() => splitIntoPassages(Array.from({ length: 101 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n"))).toThrow(/limit is 100/);
    expect(() => splitIntoPassages("1. " + "x".repeat(MAX_DOCUMENT_CHARS))).toThrow(/limit is 20000/);
  });
});

describe("embeddings", () => {
  it("the test embedder gives the same 1,024 numbers every time, scaled to length 1", () => {
    const v = testEmbedOne("Opened items can be returned within 14 days");
    expect(v).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(testEmbedOne("Opened items can be returned within 14 days")).toEqual(v);
    expect(Math.hypot(...v)).toBeCloseTo(1, 6);
  });

  it("fails loudly on a vector of the wrong size", () => {
    expect(() => checkVectors([new Array(768).fill(0.1)], 1)).toThrow(/768 numbers; the column needs exactly 1024/);
    expect(() => checkVectors([], 1)).toThrow(/Expected 1 embedding/);
  });
});

let admin: Connected; // admin of a company with company-a's policies
let member: Connected; // a member of that same company
let empty: Connected; // a company with no policies at all

beforeAll(async () => {
  admin = await connectUser({ name: "Policy Admin" });
  await seedCompany(admin.orgId);
  await loadPolicies(admin.orgId, "company-a");
  const other = await connectUser({ name: "Policy Member" });
  await addMember(admin.orgId, other.userId, "member");
  const { email } = (await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(other.userId).first<{ email: string }>())!;
  member = await connectUser({ existingEmail: email, companyName: "Policy Admin's company" });
  empty = await connectUser({ name: "No Policies" });
});

describe("search_sales_policy", () => {
  it("answers with cited rules: document and line", async () => {
    const reply = await callToolAs(admin.token, "search_sales_policy", { question: "Can a new customer's first order get 10% off?" });
    expect(reply.isError).toBeFalsy();
    expect(reply.structuredContent.abstained).toBe(false);
    expect(reply.structuredContent.passages[0]).toMatchObject({ document_id: "discounts", line: 5, document_title: "Discount policy" });
    expect(reply.content[0].text).toContain("(discounts, line 5)");
  });

  it("abstains on a question the policies don't cover", async () => {
    const reply = await callToolAs(admin.token, "search_sales_policy", { question: "What is the office wifi password?" });
    expect(reply.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(reply.content[0].text).toMatch(/^ABSTAINED/);
  });

  it("abstains, and says why, for a company with no policies", async () => {
    const reply = await callToolAs(empty.token, "search_sales_policy", { question: "Can a new customer get a discount?" });
    expect(reply.structuredContent.abstained).toBe(true);
    expect(reply.structuredContent.message).toContain("no policy documents");
  });
});

describe("find_products", () => {
  it("finds a product by what it is for", async () => {
    const reply = await callToolAs(admin.token, "find_products", { need: "something that fastens sheets of paper together" });
    expect(reply.structuredContent.abstained).toBe(false);
    expect(reply.structuredContent.products[0].name).toBe("Stapler");
  });

  it("abstains when nothing in the catalog fits", async () => {
    const reply = await callToolAs(admin.token, "find_products", { need: "a fridge for keeping vaccines cold" });
    expect(reply.structuredContent.abstained).toBe(true);
  });
});

describe("add_policy_document", () => {
  const delivery = "# Delivery policy\n\n1. Delivery is free for orders above PKR 20,000.\n2. Orders placed before noon are delivered the next working day.";

  it("is for admins only", async () => {
    const reply = await callToolAs(member.token, "add_policy_document", { document_id: "delivery", title: "Delivery policy", content: delivery });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("403 Forbidden");
  });

  it("adds a document, makes it searchable, and replaces it in one go", async () => {
    const added = await callToolAs(admin.token, "add_policy_document", { document_id: "delivery", title: "Delivery policy", content: delivery });
    expect(added.structuredContent).toEqual({ document_id: "delivery", title: "Delivery policy", passages: 2, replaced: false });
    const found = await callToolAs(admin.token, "search_sales_policy", { question: "Is delivery free for big orders?" });
    expect(found.structuredContent.passages[0]).toMatchObject({ document_id: "delivery", line: 3 });

    const replaced = await callToolAs(admin.token, "add_policy_document", {
      document_id: "delivery",
      title: "Delivery policy",
      content: "1. Delivery costs PKR 300 on every order.",
    });
    expect(replaced.structuredContent).toMatchObject({ passages: 1, replaced: true });
    const rows = await sqlAs<{ n: number }>("app", "SELECT count(*)::int AS n FROM policy_passages WHERE document_id = 'delivery'", [], admin.orgId);
    expect(rows[0].n).toBe(1);
  });

  it("returns clear errors for a document that is too large or has no rules", async () => {
    const big = await callToolAs(admin.token, "add_policy_document", { document_id: "big", title: "Big", content: "1. " + "x".repeat(MAX_DOCUMENT_CHARS) });
    expect(big.isError).toBe(true);
    expect(big.content[0].text).toContain("Nothing was saved");
    const none = await callToolAs(admin.token, "add_policy_document", { document_id: "none", title: "None", content: "No rules here." });
    expect(none.content[0].text).toContain("no numbered rules");
  });
});

describe("annotations", () => {
  it("the two searches are read-only; adding a document is destructive and idempotent", async () => {
    const { result } = await rpcAs(admin.token, "tools/list");
    const byName = Object.fromEntries(result.tools.map((t: any) => [t.name, t.annotations]));
    expect(byName.search_sales_policy.readOnlyHint).toBe(true);
    expect(byName.find_products.readOnlyHint).toBe(true);
    expect(byName.add_policy_document).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  });
});
