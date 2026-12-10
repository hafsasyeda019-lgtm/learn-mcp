// Step 08: measures retrieval with the fixed question set in evals/retrieval.json.
//
//   npm run eval:retrieval            the REAL model (bge-m3), on step-11-dev
//   npm run eval:retrieval -- --explain   also shows EXPLAIN for one search
//   npm run eval:retrieval:ci         the test embedder, and FAILS if a score
//                                     is below evals/baseline.json (what CI runs)
//   ... --write-baseline              saves the scores as the new baseline
//
// It loads both policy sets into two fixed eval companies (as the owner),
// then asks every question as the CONNECTOR role with the company set, using
// the very same searchPolicies() and threshold as the search_sales_policy tool.
// Two numbers come out:
//   found in top 3   answered questions whose expected rule came back
//   abstentions      off-topic questions where the search correctly abstained
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadPolicySet, type PolicySet } from "../db/policies.ts";
import { testEmbedder, toVectorLiteral } from "../src/embeddings.ts";
import { searchPolicies } from "../src/policy-search.ts";
import { withTenantTx } from "./pg-tx.ts";
import { restEmbedder } from "./workers-ai-rest.ts";

type Expect = { document_id: string; line: number } | "abstain";
interface QuestionSet {
  companies: Record<PolicySet, string>;
  questions: { id: string; company: PolicySet; question: string; expect: Expect }[];
}

const args = process.argv.slice(2);
const root = path.join(import.meta.dirname, "..");
const set: QuestionSet = JSON.parse(readFileSync(path.join(root, "evals", "retrieval.json"), "utf8"));
const embedder = args.includes("--test-embedder") ? testEmbedder : restEmbedder();

const ownerUrl = process.env.DATABASE_URL;
if (!ownerUrl || ownerUrl.includes("replace-with")) {
  console.error("DATABASE_URL is missing (the step-11-dev owner connection string, in .dev.vars).");
  process.exit(1);
}
// Search as the connector role, like the Worker, when its URL is there.
const appUrl = process.env.APP_DATABASE_URL && !process.env.APP_DATABASE_URL.includes("replace-with") ? process.env.APP_DATABASE_URL : ownerUrl;
console.log(`Retrieval eval with ${embedder.model}, searching as ${new URL(appUrl).username} on ${new URL(appUrl).host}\n`);

// 1. Load the policies into the eval companies (replaces them if already there).
for (const [policySet, orgId] of Object.entries(set.companies) as [PolicySet, string][]) {
  await withTenantTx(ownerUrl, orgId, (tx) => loadPolicySet(tx, orgId, policySet, embedder));
}

// 2. Ask every question (one embedding call for all of them).
const vectors = await embedder.embed(set.questions.map((q) => q.question));
let found = 0;
let abstained = 0;
const answeredSims: number[] = []; // the expected rule's similarity, per answered question
const offTopicSims: number[] = []; // the best similarity, per off-topic question
const rows = [];
for (const [i, q] of set.questions.entries()) {
  const orgId = set.companies[q.company];
  const result = await withTenantTx(appUrl, orgId, (tx) => searchPolicies(tx, orgId, vectors[i], embedder.model));
  let ok: boolean;
  let detail: string;
  if (q.expect === "abstain") {
    ok = result.abstained;
    if (result.bestSimilarity !== null) offTopicSims.push(result.bestSimilarity);
    detail = ok ? `abstained (best ${result.bestSimilarity})` : `did NOT abstain: ${result.hits.map((h) => `${h.document_id}:${h.line} ${h.similarity}`).join(", ")}`;
    if (ok) abstained++;
  } else {
    const expect = q.expect;
    const hit = result.hits.find((h) => h.document_id === expect.document_id && h.line === expect.line);
    ok = Boolean(hit);
    if (hit) answeredSims.push(hit.similarity);
    detail = ok
      ? `found ${expect.document_id}:${expect.line} at ${hit!.similarity}`
      : `MISSED ${expect.document_id}:${expect.line}; got ${result.hits.map((h) => `${h.document_id}:${h.line} ${h.similarity}`).join(", ") || `nothing (abstained, best ${result.bestSimilarity})`}`;
    if (ok) found++;
  }
  rows.push({ id: q.id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${q.id}  ${q.question}\n      ${detail}`);
}

const answered = set.questions.filter((q) => q.expect !== "abstain").length;
const offTopic = set.questions.length - answered;
const threshold = (await import("../src/embeddings.ts")).SIMILARITY_THRESHOLD[embedder.model];
console.log(`\nFound in top 3: ${found}/${answered}   Correct abstentions: ${abstained}/${offTopic}   Threshold: ${threshold}`);
if (answeredSims.length && offTopicSims.length) {
  console.log(`Tuning: lowest expected-rule similarity ${Math.min(...answeredSims)}, highest off-topic similarity ${Math.max(...offTopicSims)}.`);
  console.log("A threshold between those two numbers keeps every found answer and abstains on every off-topic question.");
}

const scores = { model: embedder.model, threshold, found, answered, abstained, offTopic, ranAt: new Date().toISOString() };
writeFileSync(path.join(root, "evals", `results-${embedder.model.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}.json`), JSON.stringify({ ...scores, rows }, null, 2) + "\n");

// 3. EXPLAIN one search: does Postgres use the vector index at this size?
if (args.includes("--explain")) {
  const orgId = set.companies["company-a"];
  const plan = await withTenantTx(appUrl, orgId, (tx) =>
    tx.query<{ "QUERY PLAN": string }>(
      `EXPLAIN ANALYZE SELECT document_id, line FROM policy_passages
       WHERE org_id = $1 AND embedding_model = $3 ORDER BY embedding <=> $2::vector LIMIT 3`,
      [orgId, toVectorLiteral(vectors[0]), embedder.model],
    ),
  );
  console.log("\nEXPLAIN ANALYZE for one search:\n" + plan.map((r) => "  " + r["QUERY PLAN"].replace(/'\[[^']*\]'/, "'[the question's 1,024 numbers]'")).join("\n"));
}

// 4. CI: compare with the baseline, and fail if either number dropped.
const baselineFile = path.join(root, "evals", "baseline.json");
if (args.includes("--write-baseline")) {
  const all = JSON.parse(readFileSync(baselineFile, "utf8"));
  all[embedder.model] = { found, abstained };
  writeFileSync(baselineFile, JSON.stringify(all, null, 2) + "\n");
  console.log(`Baseline for ${embedder.model} saved: found ${found}, abstained ${abstained}.`);
}
if (args.includes("--ci")) {
  const base = JSON.parse(readFileSync(baselineFile, "utf8"))[embedder.model] as { found: number; abstained: number } | undefined;
  if (!base) {
    console.error(`No baseline for ${embedder.model} in evals/baseline.json.`);
    process.exit(1);
  }
  if (found < base.found || abstained < base.abstained) {
    console.error(`RETRIEVAL GOT WORSE: found ${found} (baseline ${base.found}), abstained ${abstained} (baseline ${base.abstained}).`);
    process.exit(1);
  }
  console.log(`OK: at or above the baseline (found ${base.found}, abstained ${base.abstained}).`);
}
