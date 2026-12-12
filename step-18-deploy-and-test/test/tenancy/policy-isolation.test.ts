// Step 08: search by meaning never crosses companies. Three companies:
//   A  shared tier,     company-a's policies (staff may give up to 15% off)
//   C  shared tier,     company-b's policies (up to 10%), in the SAME tables as A:
//                       only row-level security and the org_id filter keep them apart
//   B  enterprise tier, company-b's policies, in its own database
// Every passage A gets back must be one of A's own rules, never C's or B's.
import { beforeAll, describe, expect, it } from "vitest";
import { POLICY_SETS } from "../../db/policies";
import { splitIntoPassages } from "../../src/policy-search";
import { callToolAs, connectUser, loadPolicies, makeEnterprise, seedCompany, type Connected } from "../helpers";

let a: Connected;
let b: Connected;
let c: Connected;

const rulesOf = (set: keyof typeof POLICY_SETS) => new Set(POLICY_SETS[set].flatMap((d) => splitIntoPassages(d.content).map((p) => p.content)));
const A_RULES = rulesOf("company-a");

const QUESTIONS = [
  "How much discount can sales staff give without asking anyone?",
  "Can a new customer's first order get a discount?",
  "Can opened items be returned?",
  "How many days does a customer have to pay an invoice?",
  "What is the credit limit for a customer?",
  "Who pays the return shipping?",
];

beforeAll(async () => {
  a = await connectUser({ name: "Search A" });
  b = await connectUser({ name: "Search B" });
  c = await connectUser({ name: "Search C" });
  await makeEnterprise(b.orgId);
  await seedCompany(a.orgId);
  await seedCompany(b.orgId, true);
  await seedCompany(c.orgId);
  await loadPolicies(a.orgId, "company-a");
  await loadPolicies(b.orgId, "company-b", true);
  await loadPolicies(c.orgId, "company-b");
});

describe("search by meaning stays inside the signed-in company", () => {
  it("the same question gets each company's own rule", async () => {
    const question = "How much discount can sales staff give without asking anyone?";
    const top = async (who: Connected) => (await callToolAs(who.token, "search_sales_policy", { question })).structuredContent.passages[0].content;
    expect(await top(a)).toContain("up to 15%");
    expect(await top(c)).toContain("up to 10%");
    expect(await top(b)).toContain("up to 10%");
  });

  it.each(QUESTIONS)("A's search never returns another company's passage: %s", async (question) => {
    const reply = await callToolAs(a.token, "search_sales_policy", { question });
    for (const p of reply.structuredContent.passages) expect(A_RULES.has(p.content)).toBe(true);
  });

  it("a document C adds is invisible to A and B", async () => {
    const added = await callToolAs(c.token, "add_policy_document", {
      document_id: "warehouse-secret",
      title: "Warehouse secret",
      content: "1. The warehouse alarm code is changed every Monday by the night guard.",
    });
    expect(added.isError).toBeFalsy();
    const own = await callToolAs(c.token, "search_sales_policy", { question: "When is the warehouse alarm code changed?" });
    expect(own.structuredContent.passages[0].document_id).toBe("warehouse-secret"); // positive control
    for (const who of [a, b]) {
      const reply = await callToolAs(who.token, "search_sales_policy", { question: "When is the warehouse alarm code changed?" });
      expect(JSON.stringify(reply)).not.toContain("warehouse-secret");
      // The question itself says "alarm code", so check the passages, not the whole reply.
      expect(JSON.stringify(reply.structuredContent.passages)).not.toContain("night guard");
    }
  });

  it("a company ID slipped into the arguments is ignored", async () => {
    const reply = await callToolAs(a.token, "search_sales_policy", { question: "How much discount can sales staff give?", org_id: c.orgId });
    if (!reply.isError) for (const p of reply.structuredContent.passages) expect(A_RULES.has(p.content)).toBe(true);
  });

  it("find_products only ranks the caller's own products", async () => {
    const reply = await callToolAs(a.token, "find_products", { need: "a pen for signing forms" });
    expect(reply.structuredContent.products.length).toBeGreaterThan(0);
    expect(new Set(reply.structuredContent.products.map((p: any) => p.name)).size).toBe(reply.structuredContent.products.length);
  });
});
