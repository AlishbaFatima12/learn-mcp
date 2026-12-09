// npm run eval:retrieval: measures retrieval with the fixed question set in
// evals/retrieval.json (book lesson 19.16) and fails if it got worse.
//
//   npm run eval:retrieval                  bge-m3 if WORKERS_AI_API_TOKEN is set, else the test embedder
//   npm run eval:retrieval -- --test        the test embedder (what CI runs: no network, no account)
//   npm run eval:retrieval -- --write-baseline   record today's numbers as the new floor
//
// For each company it embeds that company's policy passages exactly as
// npm run embed stores them ("<title>: <rule>"), embeds each question with
// the same model, and ranks that company's passages only by cosine
// similarity, the same number pgvector's 1 - (a <=> b) gives, so the ranking
// matches an exact search in the database. Then it applies the threshold the
// Worker uses (src/embedding.ts THRESHOLDS) and reports:
//   found in top 3   the expected document and line is among the three
//                    nearest passages, and the search did not abstain
//   abstentions      off-topic questions where the search abstained
// It exits 1 if either number is below evals/baseline.json for this embedder.
// It also prints how close each question came, to tune the threshold, and a
// words-versus-meaning comparison for product search (report only).

import { readFile, writeFile } from "node:fs/promises";
import { THRESHOLDS, cosineSimilarity } from "../src/embedding.ts";
import { passageText } from "../src/passages.ts";
import { pickEmbedder } from "./embedder.mjs";
import { loadPolicies } from "./policies.mjs";

const args = process.argv.slice(2);
const SET = new URL("../evals/retrieval.json", import.meta.url);
const BASELINE = new URL("../evals/baseline.json", import.meta.url);
const MIGRATION = new URL("../db/migrations/0009_semantic_search.sql", import.meta.url);

const set = JSON.parse(await readFile(SET, "utf8"));
const embedder = pickEmbedder({ test: args.includes("--test") || !process.env.WORKERS_AI_API_TOKEN });
const threshold = THRESHOLDS[embedder.name];
const pct = (n, d) => `${n}/${d} (${Math.round((100 * n) / d)}%)`;

console.log(`Retrieval eval with the ${embedder.name} embedder, policy threshold ${threshold.policy}\n`);

// ── Policies: cite or abstain ──

const index = {};
for (const company of set.companies) {
  const docs = await loadPolicies(company);
  const passages = docs.flatMap((d) => d.passages.map((p) => ({ document: d.documentId, title: d.title, ...p })));
  const vectors = await embedder.embed(passages.map((p) => passageText(p.title, p.content)));
  index[company] = passages.map((p, i) => ({ ...p, vector: vectors[i] }));
}

const questionVectors = await embedder.embed(set.questions.map((q) => q.question));
let found = 0;
let answerable = 0;
let abstained = 0;
let offTopic = 0;
const closest = { answerable: [], offTopic: [] };

for (const [i, q] of set.questions.entries()) {
  const ranked = index[q.company]
    .map((p) => ({ ...p, similarity: cosineSimilarity(questionVectors[i], p.vector) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);
  const best = ranked[0].similarity;
  const abstains = best < threshold.policy;
  const top = ranked.map((r) => `${r.document}:${r.line} ${r.similarity.toFixed(3)}`).join(", ");
  let verdict;
  if (q.expect === "abstain") {
    offTopic++;
    closest.offTopic.push(best);
    if (abstains) abstained++;
    verdict = abstains ? "ok   abstained" : "MISS answered an off-topic question";
  } else {
    answerable++;
    closest.answerable.push(best);
    const hit = ranked.some((r) => r.document === q.expect.document && r.line === q.expect.line);
    if (hit && !abstains) found++;
    verdict = hit && !abstains ? "ok   found" : abstains ? "MISS abstained" : `MISS expected ${q.expect.document}:${q.expect.line}`;
  }
  console.log(`${verdict.padEnd(40)} [${q.company}] ${q.question}\n${" ".repeat(41)}top 3: ${top}`);
}

const result = { foundInTop3: found, answerable, correctAbstentions: abstained, offTopic };
console.log(`\nFound in top 3: ${pct(found, answerable)}   Correct abstentions: ${pct(abstained, offTopic)}`);
const lowestAnswerable = Math.min(...closest.answerable);
const highestOffTopic = Math.max(...closest.offTopic);
console.log(
  `Threshold check: the lowest best-similarity of an answerable question is ${lowestAnswerable.toFixed(3)}, ` +
    `the highest of an off-topic one is ${highestOffTopic.toFixed(3)}; the threshold (${threshold.policy}) should sit between them.`,
);

// ── Products: search by words beside search by meaning (report only) ──

const catalog = [...(await readFile(MIGRATION, "utf8")).matchAll(/\('((?:[^']|'')+)', '((?:[^']|'')+)'\)/g)].map((m) => ({
  name: m[1].replace(/''/g, "'"),
  description: m[2].replace(/''/g, "'"),
}));
const productVectors = await embedder.embed(catalog.map((p) => `${p.name}: ${p.description}`));
const needVectors = await embedder.embed(set.products.questions.map((q) => q.need));
const words = (s) => new Set(s.toLowerCase().match(/[a-z0-9]+/g) ?? []);
const rankOf = (list, name) => list.findIndex((p) => p.name === name);
const tally = { meaning: 0, words: 0, hybrid: 0 };

console.log(`\nProducts (${catalog.length} in the sample catalog), rank of the expected product (1 = first, - = not in top 3):`);
for (const [i, q] of set.products.questions.entries()) {
  const byMeaning = catalog
    .map((p, j) => ({ ...p, score: cosineSimilarity(needVectors[i], productVectors[j]) }))
    .sort((a, b) => b.score - a.score);
  // Search by words, like Postgres full-text search: products that contain
  // every word of the query, in catalog order.
  const need = [...words(q.need)];
  const byWords = catalog.filter((p) => {
    const have = words(`${p.name} ${p.description}`);
    return need.every((w) => have.has(w));
  });
  // Hybrid: reciprocal rank fusion of the two lists (k = 60).
  const rrf = new Map();
  byMeaning.forEach((p, r) => rrf.set(p.name, (rrf.get(p.name) ?? 0) + 1 / (60 + r + 1)));
  byWords.forEach((p, r) => rrf.set(p.name, (rrf.get(p.name) ?? 0) + 1 / (60 + r + 1)));
  const hybrid = [...rrf.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => ({ name }));
  const show = (list) => {
    const r = rankOf(list, q.expect);
    return r >= 0 && r < 3 ? String(r + 1) : "-";
  };
  const ranks = { meaning: show(byMeaning), words: show(byWords), hybrid: show(hybrid) };
  for (const k of Object.keys(tally)) if (ranks[k] !== "-") tally[k]++;
  console.log(
    `  meaning ${ranks.meaning}  words ${ranks.words}  hybrid ${ranks.hybrid}   ${q.code ? "[code] " : ""}"${q.need}" -> ${q.expect}` +
      `  (meaning's best similarity ${byMeaning[0].score.toFixed(3)}, product threshold ${threshold.product})`,
  );
}
const n = set.products.questions.length;
console.log(`  In top 3: meaning ${tally.meaning}/${n}, words ${tally.words}/${n}, hybrid ${tally.hybrid}/${n}`);

// ── Gate ──

const baselines = JSON.parse(await readFile(BASELINE, "utf8").catch(() => "{}"));
if (args.includes("--write-baseline")) {
  baselines[embedder.name] = { foundInTop3: found, correctAbstentions: abstained };
  await writeFile(BASELINE, `${JSON.stringify(baselines, null, 2)}\n`);
  console.log(`\nWrote the ${embedder.name} baseline to evals/baseline.json.`);
} else {
  const floor = baselines[embedder.name];
  if (!floor) {
    console.error(`\nNo baseline for ${embedder.name} in evals/baseline.json. Run with --write-baseline once.`);
    process.exit(1);
  }
  const worse = [];
  if (found < floor.foundInTop3) worse.push(`found in top 3 dropped from ${floor.foundInTop3} to ${found}`);
  if (abstained < floor.correctAbstentions) worse.push(`correct abstentions dropped from ${floor.correctAbstentions} to ${abstained}`);
  if (worse.length) {
    console.error(`\nFAIL: retrieval got worse: ${worse.join("; ")}.`);
    process.exit(1);
  }
  console.log(`\nPASS: at or above the baseline (${floor.foundInTop3} found, ${floor.correctAbstentions} abstentions).`);
}
console.log(JSON.stringify(result));
