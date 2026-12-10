// Shows how Postgres runs search_sales_policy's query: with a sequential
// scan, or through the HNSW vector index (migration 0010).
//
//   node --env-file=.env scripts/explain-search.mjs --org <companyId>
//
// Runs as stockroom_app (the Worker's role, row-level security on) on the
// dev branch, inside a transaction with the company set, exactly like
// forTenant. The question vector is the company's own first passage, so no
// Workers AI call is needed. Prints the plan twice: as the planner chooses,
// then with sequential and bitmap scans discouraged, to see if the HNSW index CAN be used.

import pg from "pg";

const org = process.argv[process.argv.indexOf("--org") + 1];
if (!process.argv.includes("--org") || !org) {
  console.error("Usage: node --env-file=.env scripts/explain-search.mjs --org <companyId>");
  process.exit(1);
}
const url = process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE;
if (!url) throw new Error("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE is not set (see .env.example).");

const client = new pg.Client({ connectionString: url });
client.on("error", () => {});
await client.connect();
const SEARCH = `
  SELECT p.document_id, p.line, 1 - (p.embedding <=> $2::vector) AS similarity
  FROM policy_passages p
  WHERE p.org_id = $1
  ORDER BY p.embedding <=> $2::vector
  LIMIT 3`;
try {
  await client.query("BEGIN READ ONLY");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
  const sample = await client.query("SELECT embedding::text AS v FROM policy_passages WHERE org_id = $1 LIMIT 1", [org]);
  if (!sample.rows[0]) throw new Error(`Company ${org} has no passages on this branch. Run npm run embed first.`);
  const counts = await client.query("SELECT count(*)::int AS n FROM policy_passages");
  console.log(`${counts.rows[0].n} passage(s) visible to this company.\n`);
  const plan = async (label, sql = SEARCH, params = [org, sample.rows[0].v]) => {
    const { rows } = await client.query(`EXPLAIN (ANALYZE, COSTS, BUFFERS) ${sql}`, params);
    console.log(`-- ${label}\n${rows.map((r) => r["QUERY PLAN"].replace(/'\[[^\]]*\]'::vector/g, "<question vector>")).join("\n")}\n`);
  };
  await plan("As the planner chooses");
  await client.query("SET LOCAL enable_seqscan = off");
  await client.query("SET LOCAL enable_bitmapscan = off");
  await plan("With sequential and bitmap scans discouraged, to see whether the HNSW index can be used");
  // Only when the query has no org_id condition for the primary key to use
  // does the HNSW index serve the ORDER BY; row-level security then filters
  // the index's results afterwards, which is why src/search.ts turns on the
  // iterative index scan.
  await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
  await plan(
    "No WHERE org_id (row-level security alone filters), sequential scans discouraged",
    "SELECT document_id, line FROM policy_passages ORDER BY embedding <=> $1::vector LIMIT 3",
    [sample.rows[0].v],
  );
  await client.query("ROLLBACK");
} finally {
  await client.end();
}
