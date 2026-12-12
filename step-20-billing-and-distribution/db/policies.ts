// Step 08: the sample sales policies for two companies, and the loader that
// splits, embeds and stores them. Shared by `npm run embed` (your companies),
// the retrieval eval (two fixed eval companies) and the tests, so all three
// load them exactly the same way.
//
// The two sets differ on purpose, so "the same question, each company's own
// answer" can be seen: company A allows up to 15% off, company B only 10%.
// Each rule sits on its own numbered line; the line number is the citation.
import type { Tx } from "../src/db.ts";
import type { Embedder } from "../src/embeddings.ts";
import { passageText, productsToEmbed, replaceDocument, saveProductEmbedding, splitIntoPassages } from "../src/policy-search.ts";

export interface PolicyDocument {
  documentId: string;
  title: string;
  content: string;
}

export const POLICY_SETS = {
  "company-a": [
    {
      documentId: "discounts",
      title: "Discount policy",
      content: `# Discount policy

1. Sales staff may give a discount of up to 15% on any single order without asking anyone.
2. Discounts above 15% and up to 25% need written approval from the sales manager before the order is confirmed.
3. A new customer's first order may get at most 10% off.
4. Orders of 100 or more units of one product get an automatic 5% volume discount, which counts toward the 15% limit.
5. A4 Copy Paper (500) is never discounted, because its margin is too low.`,
    },
    {
      documentId: "returns",
      title: "Returns policy",
      content: `# Returns policy

1. Customers may return unopened items within 30 days of delivery for a full refund.
2. Opened items can be returned within 14 days for store credit only, not cash.
3. Damaged or faulty items can be returned within 90 days, and we pay the return shipping.
4. Items sold at more than 20% off are final sale and cannot be returned.
5. Refunds go back to the original payment method within 7 working days of receiving the item.`,
    },
    {
      documentId: "credit-terms",
      title: "Credit terms",
      content: `# Credit terms

1. Approved customers must pay each invoice within 30 days of the invoice date (net 30).
2. A new customer pays for its first three orders in advance before credit is offered.
3. A customer's credit limit is PKR 500,000 unless the finance manager approves more.
4. An account with an invoice unpaid after 45 days is put on hold: no new orders until it is paid.
5. Overdue balances are charged a late fee of 2% per month.`,
    },
  ],
  "company-b": [
    {
      documentId: "discounts",
      title: "Discount policy",
      content: `# Discount policy

1. Sales staff may give a discount of up to 10% on any single order without asking anyone.
2. Discounts above 10% and up to 20% need written approval from the owner before the order is confirmed.
3. A new customer's first order may get at most 5% off.
4. Volume discounts are not offered; large orders follow the same limits as any other order.
5. Clearance stock is sold at a fixed price and is never discounted further.`,
    },
    {
      documentId: "returns",
      title: "Returns policy",
      content: `# Returns policy

1. Customers may return unopened items within 15 days of delivery for a full refund.
2. Opened items cannot be returned unless they are faulty.
3. Faulty items can be returned within 60 days for a replacement or a refund.
4. The customer pays the return shipping unless the item is faulty.
5. Refunds go back to the original payment method within 10 working days of receiving the item.`,
    },
    {
      documentId: "credit-terms",
      title: "Credit terms",
      content: `# Credit terms

1. Approved customers must pay each invoice within 15 days of the invoice date (net 15).
2. A new customer pays for its first five orders in advance before credit is offered.
3. A customer's credit limit is PKR 200,000 and only the owner can raise it.
4. An account with an invoice unpaid after 30 days is put on hold: no new orders until it is paid.
5. Overdue balances are charged a late fee of 3% per month.`,
    },
  ],
} as const satisfies Record<string, readonly PolicyDocument[]>;

export type PolicySet = keyof typeof POLICY_SETS;
export const POLICY_SET_NAMES = Object.keys(POLICY_SETS) as PolicySet[];

// Loads one policy set into one company, replacing those documents if they
// are there already, and embeds any product descriptions not yet embedded by
// this model. Runs inside the caller's transaction.
export async function loadPolicySet(tx: Tx, orgId: string, set: PolicySet, embedder: Embedder): Promise<{ documents: number; passages: number; products: number }> {
  let passages = 0;
  for (const doc of POLICY_SETS[set]) {
    const parts = splitIntoPassages(doc.content);
    const vectors = await embedder.embed(parts.map((p) => passageText(doc.title, p)));
    await replaceDocument(tx, orgId, doc, parts, vectors, embedder.model);
    passages += parts.length;
  }
  const products = await productsToEmbed(tx, orgId, embedder.model);
  if (products.length) {
    const vectors = await embedder.embed(products.map((p) => p.text));
    for (const [i, p] of products.entries()) await saveProductEmbedding(tx, orgId, p.product_id, vectors[i], embedder.model);
  }
  return { documents: POLICY_SETS[set].length, passages, products: products.length };
}
