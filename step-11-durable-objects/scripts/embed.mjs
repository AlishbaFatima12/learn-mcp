// npm run embed: loads one company's policies and embeds its product
// descriptions, in that company's tenant database.
//
//   npm run embed -- --org <companyId> --policies lahore-distributors
//   npm run embed -- --org <companyId> --policies indus-industrial --db ENTERPRISE
//   npm run embed -- --org <companyId>                (products only)
//
// 1. Splits every policies/<folder>/*.md into one passage per rule, embeds
//    each as "<title>: <rule>" with bge-m3 and replaces that document for the
//    company (document, then its passages, in one transaction).
// 2. Embeds every product of the company that has a description.
//
// Runs as the owner (DATABASE_OWNER_URL, or DATABASE_OWNER_URL_<DB> for a
// dedicated database, from the git-ignored .env), and like the seed script
// sets the company for its transaction with set_config(..., true), so it
// would still be right as a role without BYPASSRLS. Embeds through the
// Workers AI REST API with WORKERS_AI_API_TOKEN (see scripts/embedder.mjs);
// EMBEDDER=test uses the test embedder instead (no network, for trying it out).

import pg from "pg";
import { toPgVector } from "../src/embedding.ts";
import { passageText } from "../src/passages.ts";
import { pickEmbedder } from "./embedder.mjs";
import { loadPolicies } from "./policies.mjs";

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const org = arg("--org");
const folder = arg("--policies");
const dbName = arg("--db");

if (!org || !/^[A-Za-z0-9_-]{1,64}$/.test(org) || (dbName && !/^[A-Z0-9_]+$/.test(dbName))) {
  console.error("Usage: npm run embed -- --org <companyId> [--policies <folder>] [--db <NAME>]");
  process.exit(1);
}
const ownerUrl = dbName ? process.env[`DATABASE_OWNER_URL_${dbName}`] : process.env.DATABASE_OWNER_URL;
if (!ownerUrl) {
  console.error(`${dbName ? `DATABASE_OWNER_URL_${dbName}` : "DATABASE_OWNER_URL"} is not set (see .env.example).`);
  process.exit(1);
}

const embedder = pickEmbedder();
const documents = folder ? await loadPolicies(folder) : [];
const client = new pg.Client({ connectionString: ownerUrl });
client.on("error", (error) => console.error(`Postgres connection error: ${error.message}`));
await client.connect();

try {
  // Embed first (network), then write everything in one short transaction.
  const docs = [];
  for (const doc of documents) {
    const vectors = await embedder.embed(doc.passages.map((p) => passageText(doc.title, p.content)));
    docs.push({ ...doc, vectors });
  }

  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
  const products = (
    await client.query("SELECT product_id, name, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id", [org])
  ).rows;
  const productVectors = await embedder.embed(products.map((p) => `${p.name}: ${p.description}`));

  for (const doc of docs) {
    await client.query(
      `INSERT INTO policy_documents AS d (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, 'npm run embed')
       ON CONFLICT (org_id, document_id) DO UPDATE
         SET title = EXCLUDED.title, version = d.version + 1, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [org, doc.documentId, doc.title],
    );
    await client.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [org, doc.documentId]);
    for (const [i, p] of doc.passages.entries()) {
      await client.query(
        "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)",
        [org, doc.documentId, p.line, p.content, toPgVector(doc.vectors[i])],
      );
    }
    console.log(`  ${doc.documentId}: "${doc.title}", ${doc.passages.length} passages`);
  }
  for (const [i, p] of products.entries()) {
    await client.query("UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2", [
      org,
      p.product_id,
      toPgVector(productVectors[i]),
    ]);
  }
  await client.query("COMMIT");
  console.log(`Embedded with ${embedder.name}: ${docs.length} document(s) and ${products.length} product(s) for company ${org}.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
