// Step 08: loads one policy set (db/policies.ts) into one company, splitting
// each document into one passage per rule, embedding them with bge-m3, and
// embedding the company's product descriptions:
//
//   npm run embed -- <company id> company-a                 dev (main) branch
//   npm run embed:prod -- <company id> company-a            step-18 branch
//   npm run embed:prod -- <company id> company-b --enterprise
//                                   (an enterprise company: its own database)
// Add --test-embedder to use the fake embedder (no Workers AI call).
//
// Safe to run again: each document is replaced, in one transaction.
// Runs as the owner role, with the company set for the transaction.
import { POLICY_SET_NAMES, loadPolicySet, type PolicySet } from "../db/policies.ts";
import { testEmbedder } from "../src/embeddings.ts";
import { withTenantTx } from "./pg-tx.ts";
import { ENTERPRISE_DB, SHARED_DB, withDatabase } from "./tenant-dbs.ts";
import { restEmbedder } from "./workers-ai-rest.ts";

const args = process.argv.slice(2);
const [orgId, set] = args.filter((a) => !a.startsWith("--"));
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || !POLICY_SET_NAMES.includes(set as PolicySet)) {
  console.error(`Usage: npm run embed -- <company id> <${POLICY_SET_NAMES.join("|")}> [--enterprise] [--test-embedder]`);
  process.exit(1);
}
// Step 18: --staging picks the step-18-staging branch (STAGING_DATABASE_URL).
const varName = args.includes("--prod") ? "PROD_DATABASE_URL" : args.includes("--staging") ? "STAGING_DATABASE_URL" : "DATABASE_URL";
const branchUrl = process.env[varName];
if (!branchUrl || branchUrl.includes("replace-with")) {
  console.error(`${varName} is missing. Put your Neon branch's owner connection string in .dev.vars.`);
  process.exit(1);
}
const database = args.includes("--enterprise") ? ENTERPRISE_DB : SHARED_DB;
const url = withDatabase(branchUrl, database);
const embedder = args.includes("--test-embedder") ? testEmbedder : restEmbedder();

console.log(`Loading ${set} policies for company ${orgId} into ${database} on host ${new URL(url).host}, with ${embedder.model}...`);
const result = await withTenantTx(url, orgId, (tx) => loadPolicySet(tx, orgId, set as PolicySet, embedder));
console.log(`Done: ${result.documents} documents, ${result.passages} passages, ${result.products} product description(s) embedded.`);
