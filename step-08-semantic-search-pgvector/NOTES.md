# Step 08 notes: Search by meaning with pgvector

Live `/mcp` URL: https://learn-mcp-step-08.f7671825.workers.dev/mcp

> **Server status (15 December 2026):** this server is live again at the URL above. I had deleted its first sign-in database or Hyperdrive connection to stay under Cloudflare's free limit of 10 while building later steps, so I redeployed the same code on a second free Cloudflare account, with its D1 sign-in database, its KV cache and two Hyperdrive connections to the same Neon branch. The old `hafsasyeda019.workers.dev` address no longer works. Accounts made before 15 December are not on this server, so sign up again to test it.


Defence video: https://www.loom.com/share/33e687cdbcef48cab216426fb7a4e859

## Setup

step-08 is used by the live Worker, while step-08-dev is used for development, testing, and evaluation.
Migration 008 was applied to all four databases.
New resources include D1 for sign-in, KV for caching settings, two Hyperdrive connections, and the Worker's AI binding.
## What changed

- `db/migrations/008_policy_search.sql`: pgvector, `policy_documents` and `policy_passages`
  (`org_id` in every key, `embedding vector(1024)`, `embedding_model`), forced row-level security,
  an HNSW index, and `description` + `description_embedding` on products.
- `src/embeddings.ts`: bge-m3 through the `AI` binding, the test embedder, the 1,024-number check,
  and the threshold.
- `src/policy-search.ts`: one passage per numbered rule, the search queries, document replacement.
- Tools: `search_sales_policy` (cites document and line, or abstains), `find_products`,
  `add_policy_document` (admins only).
- `db/policies.ts`: the policies of two companies. Company A allows up to 15% off, company B 10%.
- `npm run embed`, `npm run eval:retrieval`, and CI in `.github/workflows/step-08-retrieval.yml`.

## Retrieval results

| Run | Model | Found in top 3 | Correct abstentions | Threshold |
| --- | --- | --- | --- | --- |
| My machine (`npm run eval:retrieval`) | bge-m3 | 10/10 | 2/2 | 0.48 |
| CI (`npm run eval:retrieval:ci`) | test embedder | 9/10 | 2/2 | 0.25 |

Why I chose the threshold: with bge-m3, the lowest score of a right rule was 0.539 (a5, "Can I put copy
paper on sale?") and the highest score of an off-topic question was 0.473 (b6, "free lunch on Fridays").
Claude set 0.5. **My change:** I chose 0.48 instead, because 0.48 sits below every right answer and above every off-topic question, so nothing broke.
It still gives 10/10 found and 2/2 abstentions.

## Index and cost

- `EXPLAIN ANALYZE` at this size: `Seq Scan on policy_passages` reading 15 rows of one company, 0.2 ms.
  Postgres ignores the HNSW index here because scanning a few rows is fast and exact. The index
  starts to matter at many thousands of passages, and it gives approximate results.
- Cost per thousand passages: storage is 1,024 numbers × 4 bytes ≈ 4 KB per vector, so about 4 MB per
  1,000 passages plus the text. Embedding 1,000 rules of about 30 tokens is 30,000 tokens; at
  $0.0118 per million input tokens that is well under one cent, and inside the free daily allowance.

## Tests

`npm test`: 174 tests in 11 files pass, including `test/tenancy/policy-isolation.test.ts`, which shows that one
company's search never returns another company's passage.

## Practice questions

Practice: 1 C, 2 D, 3 A, 4 C, 5 C, 6 A, 7 C, 8 B, 9 C, 10 D. Score: 6/10 (missed 1, 3, 5 and 7).

I skipped the optional hybrid search (search by words beside search by meaning).

## Reflection

- **What I learned:** I learned some new definitions, and how to check the code and understand which code does what.
- **What was hard and how I got past it:** The difficult part was explaining it, but I got past it by understanding the concepts by myself.
- **What I will learn next on my own:** I will learn more about explaining things on my own.
