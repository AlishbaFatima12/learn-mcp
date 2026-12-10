// The embedder for the Node scripts (npm run embed, npm run eval:retrieval):
// the SAME model as the Worker, bge-m3, called over the Workers AI REST API,
// or the same deterministic test embedder the tests use.
//
// The real model needs, in the git-ignored .env:
//   WORKERS_AI_ACCOUNT_ID  your Cloudflare account ID (npx wrangler whoami)
//   WORKERS_AI_API_TOKEN   an API token with the "Workers AI: Read" permission
// Not named CLOUDFLARE_API_TOKEN on purpose: Wrangler would pick that up and
// use it for deploys too.

import { DIMENSIONS, EMBEDDING_MODEL, checkVectors, testEmbed } from "../src/embedding.ts";

const BATCH = 50;

/** "test" if asked for (EMBEDDER=test or --test), else bge-m3, which needs the token. */
export function pickEmbedder({ test = false } = {}) {
  if (test || process.env.EMBEDDER === "test") return { name: "test", embed: async (texts) => testEmbed(texts) };
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!account || !token) {
    throw new Error("Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env (see .env.example), or use EMBEDDER=test.");
  }
  return {
    name: "bge-m3",
    async embed(texts) {
      const out = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.success) {
          throw new Error(`Workers AI ${res.status}: ${(body.errors ?? []).map((e) => e.message).join("; ") || res.statusText}`);
        }
        out.push(...checkVectors(body.result?.data, batch.length));
      }
      return out;
    },
  };
}

export { DIMENSIONS };
