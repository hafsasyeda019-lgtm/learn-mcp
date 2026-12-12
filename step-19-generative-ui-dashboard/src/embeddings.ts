// Step 08: embeddings. An embedding is a list of numbers a model makes from a
// text, so that texts with similar meaning get similar numbers.
//
// Two embedders share one interface:
//   bge-m3          the real model on Workers AI (@cf/baai/bge-m3), 1,024
//                   numbers per text. The Worker reaches it through the AI
//                   binding; the scripts on your machine through the REST API
//                   (scripts/workers-ai-rest.ts).
//   test-embedder   a fake but deterministic one, for unit tests and CI: no
//                   network, no Cloudflare login, the same numbers every run.
//                   It only knows which WORDS a text uses, not what it means,
//                   so it is much worse at retrieval than bge-m3. That is fine:
//                   CI only checks its score never DROPS.
//
// WHY THE SAME MODEL ON BOTH SIDES: each model has its own "map" of meaning.
// Number 17 in one model's list means something quite different from number
// 17 in another's, even when both lists are 1,024 long. Comparing a question
// embedded by one model with passages embedded by another is like comparing
// a price in rupees with one in dollars: the numbers line up, the answer is
// nonsense. So every stored vector carries the name of the model that made
// it (embedding_model), and a search only compares rows made by its own model.

// The column type in migration 008 is vector(1024); every vector must match it.
export const EMBEDDING_DIMENSIONS = 1024;

export const REAL_MODEL = "@cf/baai/bge-m3";
export const TEST_MODEL = "test-embedder-v1";
export type EmbeddingModel = typeof REAL_MODEL | typeof TEST_MODEL;

// The lowest similarity (1 = same direction, 0 = unrelated) a passage needs to
// count as an answer. Below it, the search abstains. One number per model,
// because each model spreads its scores differently.
// The bge-m3 value (0.48) was chosen from `npm run eval:retrieval`: right
// answers scored 0.539 or more, off-topic questions 0.473 or less (NOTES.md).
export const SIMILARITY_THRESHOLD: Record<EmbeddingModel, number> = {
  [REAL_MODEL]: 0.48,
  [TEST_MODEL]: 0.25,
};

export interface Embedder {
  model: EmbeddingModel;
  embed(texts: string[]): Promise<number[][]>;
}

// Fails LOUDLY unless there is one vector per text, each with exactly 1,024
// finite numbers. A wrong-sized vector would otherwise fail later, deep in an
// INSERT, or (worse) a model change would quietly mix two kinds of vectors.
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`Expected ${expected} embedding(s), got ${Array.isArray(vectors) ? vectors.length : typeof vectors}.`);
  }
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Embedding ${i} has ${Array.isArray(v) ? v.length : "no"} numbers; the column needs exactly ${EMBEDDING_DIMENSIONS}.`);
    }
    if (!v.every((x) => typeof x === "number" && Number.isFinite(x))) throw new Error(`Embedding ${i} holds something that isn't a number.`);
  });
  return vectors as number[][];
}

// pgvector reads a vector written as text: '[0.1,0.2,...]'. It goes in as a
// query PARAMETER ($1::vector), never pasted into the SQL.
export const toVectorLiteral = (v: number[]): string => `[${v.join(",")}]`;

// ---- The real model, through the Worker's AI binding.

// Workers AI takes a list of texts per call; 50 keeps each call small.
const BATCH = 50;

export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    model: REAL_MODEL,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const result = await ai.run(REAL_MODEL, { text: batch });
        // For { text: [...] } the answer is { shape: [n, 1024], data: [[...], ...] }.
        out.push(...checkVectors("data" in result ? result.data : undefined, batch.length));
      }
      return out;
    },
  };
}

// ---- The test embedder.
//
// Each word (lower-cased, common words dropped, a crude stem) is hashed to one
// of the 1,024 positions, and the list is scaled to length 1. Two texts sharing
// words point in similar directions; texts with no words in common score 0.
// A small synonym list maps a few words to the same stem, nothing more.
const STOP_WORDS = new Set(
  ("a an and are as at be by can could do does for from get gets has have how i if in into is it its may me might my no not of on or our " +
    "so than that the their them then there they this to up us was we what when where which who will with would you your still any").split(" "),
);
const SYNONYMS: Record<string, string> = { refund: "return", back: "return", off: "discount", pay: "paid", shop: "customer" };

function stem(word: string): string {
  let w = word;
  if (w.length > 5 && w.endsWith("ies")) w = w.slice(0, -3) + "y";
  else if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  return SYNONYMS[w] ?? w;
}

export function testTokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP_WORDS.has(w)).map(stem);
}

// FNV-1a: a tiny, well-known hash, so the same word always lands in the same place.
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function testEmbedOne(text: string): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = testTokens(text);
  // A text with no real words still needs a direction (a zero vector has none).
  if (tokens.length === 0) v[EMBEDDING_DIMENSIONS - 1] = 1;
  for (const t of tokens) {
    const h = fnv1a(t);
    v[h % EMBEDDING_DIMENSIONS] += h & 0x80000000 ? -1 : 1;
  }
  const length = Math.hypot(...v) || 1;
  return v.map((x) => x / length);
}

export const testEmbedder: Embedder = {
  model: TEST_MODEL,
  async embed(texts) {
    return checkVectors(texts.map(testEmbedOne), texts.length);
  },
};

// ---- Which one the Worker uses. EMBEDDER=test only in the test config
// (vitest.config.ts); production never sets it, so it always uses bge-m3.
declare global {
  namespace Cloudflare {
    interface Env {
      EMBEDDER?: string;
    }
  }
}

export function embedderFor(env: { AI: Ai; EMBEDDER?: string }): Embedder {
  return env.EMBEDDER === "test" ? testEmbedder : workersAiEmbedder(env.AI);
}
