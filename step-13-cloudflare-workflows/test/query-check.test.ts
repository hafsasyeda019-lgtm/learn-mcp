// The query check: does every tool query filter by org_id ON ITS OWN?
//
// Row-level security hides a missing WHERE org_id = $1, so the data matrix
// can't see that bug. This check runs each query twice for company A, with
// company B also holding the demo sales:
//   1. through forTenant as the connector role (row-level security on), and
//   2. as the owner role, which has BYPASSRLS, with no company set.
// If a query forgets its org_id filter, run 2 also counts B's rows and the
// two answers differ. It runs only on the step-13-dev branch.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, unscopedForChecks, type Tx } from "../src/db";
import {
  answerQuestion,
  compareDesigns,
  COMPARISONS,
  getSalesSummary,
  listOrders,
  QUESTIONS,
  SUMMARY_GROUPS,
} from "../src/sales-queries";
import { findProducts, searchPolicies } from "../src/policy-search";
import { testEmbedOne, TEST_MODEL } from "../src/embeddings";
import { connectUser, loadPolicies, seedCompany, sharedTenant, type Connected } from "./helpers";

let a: Connected;

beforeAll(async () => {
  a = await connectUser({ name: "Check A" });
  const b = await connectUser({ name: "Check B" });
  await seedCompany(a.orgId);
  await seedCompany(b.orgId);
  // Step 08: both companies hold policies and product embeddings.
  await loadPolicies(a.orgId, "company-a");
  await loadPolicies(b.orgId, "company-b");
});

const both = async <T>(fn: (tx: Tx) => Promise<T>) => ({
  scoped: await forTenant(env, sharedTenant(a), fn),
  unscoped: await unscopedForChecks(env.DATABASE_URL, fn),
});

describe("query check: every query filters by org_id by itself", () => {
  it.each(QUESTIONS)("answer_business_question %s", async (question) => {
    const { scoped, unscoped } = await both((tx) => answerQuestion(tx, a.orgId, question, {}, 50));
    expect(unscoped).toEqual(scoped);
  });

  it.each(COMPARISONS)("compare_designs %s", async (comparison) => {
    const { scoped, unscoped } = await both((tx) => compareDesigns(tx, a.orgId, comparison));
    expect(unscoped).toEqual(scoped);
  });

  it.each(SUMMARY_GROUPS)("get_sales_summary %s", async (group) => {
    const { scoped, unscoped } = await both((tx) => getSalesSummary(tx, a.orgId, group, {}, 24));
    expect(unscoped).toEqual(scoped);
  });

  it("list_orders, with and without filters", async () => {
    for (const filters of [{}, { customer: "noor" }, { product: "notebook" }]) {
      const { scoped, unscoped } = await both((tx) => listOrders(tx, a.orgId, filters, undefined, 25));
      expect(unscoped).toEqual(scoped);
    }
  });

  it("search_sales_policy and find_products (step 08)", async () => {
    for (const q of ["discount for a new customer", "opened items returned", "pay an invoice"]) {
      const v = testEmbedOne(q);
      const p = await both((tx) => searchPolicies(tx, a.orgId, v, TEST_MODEL, 10));
      expect(p.unscoped).toEqual(p.scoped);
      expect(p.scoped.hits.length).toBeGreaterThan(0);
    }
    const v = testEmbedOne("fastens paper together");
    const f = await both((tx) => findProducts(tx, a.orgId, v, TEST_MODEL, 10));
    expect(f.unscoped).toEqual(f.scoped);
  });
});
