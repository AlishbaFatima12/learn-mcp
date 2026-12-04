import type { Client } from "pg";
import { EMBEDDING_MODEL, checkVectors, embedderName, testEmbed, toPgVector } from "./embedding";
import { passageText, splitDocument } from "./passages";

/**
 * Search by meaning (book lessons 19.13 to 19.15), in the company's own
 * tenant database, inside forTenant: row-level security shows only this
 * company's passages and products, and every query ALSO filters by org_id
 * (the query check in test/query-check.test.ts proves it). The company comes
 * from the verified token, never from tool input.
 */

export type Embed = (texts: string[]) => Promise<number[][]>;

/** The Worker's embedder: bge-m3 through the AI binding, or the test one when EMBEDDER=test. */
export function embedderFor(env: Env): { name: "bge-m3" | "test"; embed: Embed } {
  const name = embedderName(env.EMBEDDER);
  if (name === "test") return { name, embed: async (texts) => testEmbed(texts) };
  return {
    name,
    embed: async (texts) => {
      // bge-m3 takes a batch of texts and returns { shape, data: number[][] }.
      const out = (await env.AI.run(EMBEDDING_MODEL, { text: texts })) as { data?: unknown };
      return checkVectors(out?.data, texts.length);
    },
  };
}

export interface PolicyHit {
  documentId: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface PolicySearch {
  abstained: boolean;
  threshold: number;
  /** Passages at or above the threshold, best first (none when abstained). */
  passages: PolicyHit[];
  /** The closest passage's similarity, even when below the threshold: how close the miss was. */
  bestSimilarity: number | null;
}

/**
 * If Postgres ever answers through the HNSW index (migration 0010, once a
 * company has many thousands of rows), the index finds the nearest rows of
 * ALL companies and the company filter is applied afterwards, so it could
 * return fewer than three. An iterative scan keeps going until it has enough
 * of this company's rows. LOCAL: for this transaction only, like the company.
 */
async function useIterativeScan(db: Client): Promise<void> {
  await db.query("SET LOCAL hnsw.iterative_scan = strict_order");
}

/** The three nearest passages of this company, by cosine distance (<=>). */
export async function nearestPassages(db: Client, orgId: string, questionVector: number[], limit = 3): Promise<PolicyHit[]> {
  await useIterativeScan(db);
  const { rows } = await db.query(
    `SELECT p.document_id AS "documentId", d.title, p.line, p.content,
            round((1 - (p.embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
     FROM policy_passages p
     JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1
     ORDER BY p.embedding <=> $2::vector
     LIMIT $3`,
    [orgId, toPgVector(questionVector), limit],
  );
  return rows as PolicyHit[];
}

/** Keep what clears the threshold; if nothing does, abstain. */
export function citeOrAbstain(hits: PolicyHit[], threshold: number): PolicySearch {
  const passages = hits.filter((h) => h.similarity >= threshold);
  return { abstained: passages.length === 0, threshold, passages, bestSimilarity: hits[0]?.similarity ?? null };
}

export async function searchPolicies(db: Client, orgId: string, questionVector: number[], threshold: number): Promise<PolicySearch> {
  return citeOrAbstain(await nearestPassages(db, orgId, questionVector), threshold);
}

export interface ProductHit {
  name: string;
  category: string;
  listPrice: number;
  description: string;
  similarity: number;
}

/** Products of this company whose description is nearest in meaning. */
export async function findProducts(db: Client, orgId: string, queryVector: number[], limit: number): Promise<{ hits: ProductHit[]; embedded: number }> {
  await useIterativeScan(db);
  const { rows } = await db.query(
    `SELECT p.name, c.name AS category, p.list_price::float8 AS "listPrice", p.description,
            round((1 - (p.description_embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
     FROM products p
     JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL
     ORDER BY p.description_embedding <=> $2::vector
     LIMIT $3`,
    [orgId, toPgVector(queryVector), limit],
  );
  const count = await db.query(
    "SELECT count(*)::int AS n FROM products WHERE org_id = $1 AND description_embedding IS NOT NULL",
    [orgId],
  );
  return { hits: rows as ProductHit[], embedded: count.rows[0].n as number };
}

export interface SavedDocument {
  documentId: string;
  title: string;
  version: number;
  passages: number;
}

/**
 * Replaces one policy document of this company in a single transaction (the
 * caller runs it inside forTenant with write: true): upsert the document,
 * delete its old passages, insert the new ones. A failure anywhere leaves the
 * previous version untouched.
 */
export async function replacePolicyDocument(
  db: Client,
  orgId: string,
  userId: string,
  doc: { documentId: string; title: string; passages: { line: number; content: string; embedding: number[] }[] },
): Promise<SavedDocument> {
  const saved = await db.query(
    `INSERT INTO policy_documents AS d (org_id, document_id, title, updated_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id) DO UPDATE
       SET title = EXCLUDED.title, version = d.version + 1, updated_at = now(), updated_by = EXCLUDED.updated_by
     WHERE d.org_id = $1
     RETURNING version`,
    [orgId, doc.documentId, doc.title, userId],
  );
  await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, doc.documentId]);
  await db.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
     SELECT $1, $2, x.line, x.content, x.embedding::vector
     FROM unnest($3::int[], $4::text[], $5::text[]) AS x(line, content, embedding)`,
    [orgId, doc.documentId, doc.passages.map((p) => p.line), doc.passages.map((p) => p.content), doc.passages.map((p) => toPgVector(p.embedding))],
  );
  return { documentId: doc.documentId, title: doc.title, version: saved.rows[0].version as number, passages: doc.passages.length };
}

/** Split, then embed every passage (title + rule) in one batch. Throws PolicyInputError for a bad document. */
export async function preparePolicyDocument(embed: Embed, title: string, text: string) {
  const passages = splitDocument(text);
  const vectors = await embed(passages.map((p) => passageText(title, p.content)));
  return passages.map((p, i) => ({ ...p, embedding: vectors[i]! }));
}
