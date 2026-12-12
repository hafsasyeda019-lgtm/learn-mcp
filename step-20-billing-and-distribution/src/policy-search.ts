// Step 08: search by meaning over the company's policies and products.
//
// Every function here takes a Tx from forTenant() (db.ts), so it runs inside
// the transaction with the company set, and row-level security only shows
// that company's rows. Each query ALSO filters by org_id itself, so a missing
// policy would still not leak (test/query-check.test.ts checks both).
//
// How a search works:
//   1. The question is embedded (embeddings.ts) into 1,024 numbers.
//   2. pgvector compares it with every passage's numbers by cosine distance,
//      `embedding <=> $1`: 0 means the same direction, 2 the opposite.
//      similarity = 1 - distance, so 1 is a perfect match.
//   3. The three closest come back with their document and line (the citation).
//   4. Any below the threshold are dropped; if none is left, we abstain.
import { z } from "zod";
import type { Tx } from "./db";
import { SIMILARITY_THRESHOLD, toVectorLiteral, type EmbeddingModel } from "./embeddings.ts";

// ---- Splitting a document into passages: one numbered rule per passage.

export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_PASSAGES = 100;
export const MAX_RULE_CHARS = 1_000;

export interface Passage {
  line: number; // the line in the document, counted from 1, so a person can find it
  content: string; // the rule's text, without its number
}

export class PolicyInputError extends Error {}

// A rule is a line that starts with a number and a dot or bracket: "3. New customers ...".
const RULE = /^\s*\d{1,3}[.)]\s+(\S.*)$/;

export function splitIntoPassages(content: string): Passage[] {
  if (content.length > MAX_DOCUMENT_CHARS) {
    throw new PolicyInputError(`The document is ${content.length} characters long; the limit is ${MAX_DOCUMENT_CHARS}. Split it into smaller documents.`);
  }
  const passages: Passage[] = [];
  content.split(/\r?\n/).forEach((text, i) => {
    const match = RULE.exec(text);
    if (match) passages.push({ line: i + 1, content: match[1].trim() });
  });
  if (passages.length === 0) throw new PolicyInputError("The document has no numbered rules. Write each rule on its own line, starting with 1., 2., 3. and so on.");
  if (passages.length > MAX_PASSAGES) throw new PolicyInputError(`The document has ${passages.length} rules; the limit is ${MAX_PASSAGES}. Split it into smaller documents.`);
  const long = passages.find((p) => p.content.length > MAX_RULE_CHARS);
  if (long) throw new PolicyInputError(`The rule on line ${long.line} is longer than ${MAX_RULE_CHARS} characters. Shorten it or split it into two rules.`);
  return passages;
}

// What gets embedded: the document's title plus the rule, so "Returns policy:
// Opened items ..." also carries what the rule is about.
export const passageText = (title: string, p: Passage) => `${title}: ${p.content}`;

// ---- Schemas shared with the tools.

export const policyHit = z.object({
  document_id: z.string().describe("The document the passage comes from, e.g. 'discounts'. Cite it."),
  document_title: z.string().describe("The document's title, e.g. 'Discount policy'."),
  line: z.number().int().describe("The line number of the rule in that document. Cite it."),
  content: z.string().describe("The rule's exact text."),
  similarity: z.number().describe("How close in meaning to the question, 0 to 1 (higher is closer)."),
});
export type PolicyHit = z.infer<typeof policyHit>;

export const productHit = z.object({
  name: z.string(),
  category: z.string(),
  list_price: z.number().describe("Today's catalog price, in the company's currency."),
  description: z.string(),
  similarity: z.number().describe("How close in meaning to the request, 0 to 1 (higher is closer)."),
});
export type ProductHit = z.infer<typeof productHit>;

export interface SearchResult<T> {
  hits: T[]; // only those at or above the threshold
  bestSimilarity: number | null; // the closest one, even if below the threshold (for tuning)
  threshold: number;
  abstained: boolean;
}

function applyThreshold<T extends { similarity: number }>(rows: T[], model: EmbeddingModel): SearchResult<T> {
  const threshold = SIMILARITY_THRESHOLD[model];
  const hits = rows.filter((r) => r.similarity >= threshold);
  return { hits, bestSimilarity: rows[0]?.similarity ?? null, threshold, abstained: hits.length === 0 };
}

const round = (n: number) => Math.round(n * 1000) / 1000;

// ---- Queries.

export async function searchPolicies(tx: Tx, orgId: string, question: number[], model: EmbeddingModel, limit = 3): Promise<SearchResult<PolicyHit>> {
  const rows = await tx.query<{ document_id: string; document_title: string; line: number; content: string; similarity: number }>(
    `SELECT p.document_id, d.title AS document_title, p.line, p.content,
            1 - (p.embedding <=> $2::vector) AS similarity
     FROM policy_passages p
     JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1 AND p.embedding_model = $3
     ORDER BY p.embedding <=> $2::vector
     LIMIT $4`,
    [orgId, toVectorLiteral(question), model, limit],
  );
  return applyThreshold(rows.map((r) => ({ ...r, similarity: round(Number(r.similarity)) })), model);
}

export async function countPolicyDocuments(tx: Tx, orgId: string): Promise<number> {
  const [row] = await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_documents WHERE org_id = $1", [orgId]);
  return row.n;
}

export async function findProducts(tx: Tx, orgId: string, request: number[], model: EmbeddingModel, limit = 3): Promise<SearchResult<ProductHit>> {
  const rows = await tx.query<{ name: string; category: string; list_price: string; description: string; similarity: number }>(
    `SELECT p.name, c.name AS category, p.list_price, p.description,
            1 - (p.description_embedding <=> $2::vector) AS similarity
     FROM products p
     JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 AND p.description_model = $3 AND p.description_embedding IS NOT NULL
     ORDER BY p.description_embedding <=> $2::vector
     LIMIT $4`,
    [orgId, toVectorLiteral(request), model, limit],
  );
  return applyThreshold(
    rows.map((r) => ({ ...r, list_price: Number(r.list_price), similarity: round(Number(r.similarity)) })),
    model,
  );
}

// Replaces one document (and all its passages) for the company. The caller
// runs it inside one forTenant transaction, so it is all or nothing: a
// failure halfway leaves the old version in place.
export async function replaceDocument(
  tx: Tx,
  orgId: string,
  doc: { documentId: string; title: string },
  passages: Passage[],
  vectors: number[][],
  model: EmbeddingModel,
): Promise<{ replaced: boolean }> {
  if (vectors.length !== passages.length) throw new Error("One vector per passage is required.");
  // ON DELETE CASCADE removes the old passages with the old document row.
  const deleted = await tx.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2 RETURNING 1", [orgId, doc.documentId]);
  await tx.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)", [orgId, doc.documentId, doc.title]);
  for (const [i, p] of passages.entries()) {
    await tx.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, $2, $3, $4, $5::vector, $6)`,
      [orgId, doc.documentId, p.line, p.content, toVectorLiteral(vectors[i]), model],
    );
  }
  return { replaced: deleted.length > 0 };
}

// Products whose description has no embedding from this model yet.
export async function productsToEmbed(tx: Tx, orgId: string, model: EmbeddingModel): Promise<{ product_id: number; text: string }[]> {
  return tx.query(
    `SELECT product_id, name || ': ' || description AS text FROM products
     WHERE org_id = $1 AND description IS NOT NULL
       AND (description_embedding IS NULL OR description_model IS DISTINCT FROM $2)
     ORDER BY product_id`,
    [orgId, model],
  );
}

export async function saveProductEmbedding(tx: Tx, orgId: string, productId: number, vector: number[], model: EmbeddingModel): Promise<void> {
  await tx.query("UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2", [
    orgId,
    productId,
    toVectorLiteral(vector),
    model,
  ]);
}
