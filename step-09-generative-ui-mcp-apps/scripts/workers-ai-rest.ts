// Step 08: bge-m3 through the Workers AI REST API, for scripts on your machine
// (npm run embed, npm run eval:retrieval). The Worker uses its AI binding
// instead; both give the same numbers for the same text.
//
// Needs two lines in .dev.vars (git-ignored):
//   WORKERS_AI_ACCOUNT_ID   your Cloudflare account id (npx wrangler whoami)
//   WORKERS_AI_API_TOKEN    a token with Workers AI permission (dashboard >
//                           Workers AI > Use REST API > Create a Workers AI API Token)
// Named so Wrangler does NOT read them: Wrangler would use a CLOUDFLARE_API_TOKEN
// it finds for deploys too, with this token's (much smaller) permissions.
import { checkVectors, REAL_MODEL, type Embedder } from "../src/embeddings.ts";

export function restEmbedder(): Embedder {
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!account || !token || account.includes("replace-with") || token.includes("replace-with")) {
    console.error("WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN must be in .dev.vars (see scripts/workers-ai-rest.ts).");
    process.exit(1);
  }
  return {
    model: REAL_MODEL,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += 50) {
        const batch = texts.slice(i, i + 50);
        const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${REAL_MODEL}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = (await response.json()) as { success?: boolean; result?: { data?: unknown }; errors?: { message: string }[] };
        if (!response.ok || !body.success) {
          throw new Error(`Workers AI said ${response.status}: ${body.errors?.map((e) => e.message).join("; ") ?? "no details"}`);
        }
        out.push(...checkVectors(body.result?.data, batch.length));
      }
      return out;
    },
  };
}
