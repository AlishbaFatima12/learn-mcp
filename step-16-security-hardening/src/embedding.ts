/**
 * Embeddings: text in, 1,024 numbers out, so that texts with similar meaning
 * get similar numbers (book lesson 19.13, field guide F4).
 *
 * The Worker embeds with bge-m3 on Workers AI through the AI binding; the
 * Node scripts (npm run embed, npm run eval:retrieval) call the same model
 * over the REST API. Questions and passages MUST use the same model: each
 * model has its own space, and a distance between vectors from two models
 * is meaningless.
 *
 * Tests and CI use testEmbed instead: deterministic, no network, no account.
 * It only knows words, not meaning, so it has its own (lower) thresholds and
 * its own baseline in the question set.
 *
 * This file imports nothing, so Node can load it directly (type stripping)
 * and the scripts share it with the Worker.
 */

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const DIMENSIONS = 1024;

/** Which embedder: the real model, or the deterministic test one. */
export type EmbedderName = "bge-m3" | "test";

/**
 * The lowest similarity (1 − cosine distance) a search accepts. Below it
 * the tool abstains rather than offer the closest wrong passage. Tuned with
 * npm run eval:retrieval (see NOTES.md); each embedder has its own scale.
 */
export const THRESHOLDS: Record<EmbedderName, { policy: number; product: number }> = {
  "bge-m3": { policy: 0.48, product: 0.45 },
  test: { policy: 0.15, product: 0.2 },
};

export function embedderName(value: string | undefined): EmbedderName {
  return value === "test" ? "test" : "bge-m3";
}

/** Fails loudly unless there is one vector per text, each of exactly 1,024 finite numbers. */
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`Embedding failed: expected ${expected} vector(s), got ${Array.isArray(vectors) ? vectors.length : typeof vectors}`);
  }
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== DIMENSIONS || !v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Embedding failed: vector ${i} has ${Array.isArray(v) ? v.length : 0} numbers, expected ${DIMENSIONS}`);
    }
  });
  return vectors as number[][];
}

/** pgvector's text form, passed as a bind parameter and cast with ::vector. */
export function toPgVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

/** Cosine similarity, the same number pgvector gives as 1 − (a <=> b). */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

// ── The test embedder ──

const STOP_WORDS = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its me my of on or our than that the their them then there this to us was we what when where which who will with you your".split(
    " ",
  ),
);

/** Lowercase words, minus stop words, with plural and -ing/-ed endings cut (very rough stemming). */
export function testTokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((w) => !STOP_WORDS.has(w))
    .map((w) => w.replace(/(ing|ed|es|s)$/, "") || w);
}

/** FNV-1a: a fixed hash, so the same word always lands in the same dimension. */
function hash(word: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * A deterministic stand-in for the model: each word adds ±1 to one of the
 * 1,024 dimensions (a "hashed bag of words"), then the vector is scaled to
 * length 1. Texts that share words point the same way; texts with no words
 * in common are about 0 apart. It finds rules that use the question's words
 * and misses paraphrases, which is exactly the gap a real model closes.
 */
export function testEmbed(texts: string[]): number[][] {
  return texts.map((text) => {
    const v = new Array<number>(DIMENSIONS).fill(0);
    for (const token of testTokens(text)) {
      const h = hash(token);
      v[h % DIMENSIONS]! += h & 0x80000000 ? -1 : 1;
    }
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    // An empty text still needs 1,024 numbers; a tiny constant keeps it valid.
    return norm === 0 ? v.map(() => 1 / Math.sqrt(DIMENSIONS)) : v.map((x) => x / norm);
  });
}
