# Step 08: Search by meaning with pgvector

Live MCP URL: https://learn-mcp-step-08.alishbafatima25.workers.dev/mcp

## What this step adds

- **pgvector in the same Neon tables and the same row-level security** (`db/migrations/0009_semantic_search.sql`):
  - `policy_documents` and `policy_passages` (`org_id`, `document_id`, `line`, `content`, `embedding vector(1024)`), with the company in every key.
  - A `description` sentence and a `description_embedding` for every sample product.
  - Forced RLS with `USING` and `WITH CHECK` on both new tables, exactly like step 6.
  - Applied to every tenant database (shared `neondb` and dedicated `tenant_enterprise`) with `npm run db:migrate:all`.
- **Embeddings:** bge-m3 on Workers AI (`@cf/baai/bge-m3`, 1,024 numbers) through the `AI` binding (`src/embedding.ts`, `src/search.ts`).
  - `checkVectors()` fails loudly unless every vector has exactly 1,024 numbers.
  - A deterministic test embedder (`EMBEDDER=test`, a hashed bag of words) for the tests and CI, with `remoteBindings: false`, so they need no network and no Cloudflare login.
- **One passage per rule** (`src/passages.ts`): line N of a document is rule N, so a citation is `(document, line N)`. The Worker and the Node scripts split documents with the same code.
- **Policies for two companies** (`policies/`):
  - discounts, returns and credit terms, as numbered rules
  - Lahore Distributors' discount limit is 10%; Indus Industrial's is 5%
  - loaded with `npm run embed -- --org <id> --policies <folder> [--db ENTERPRISE]`, which also embeds the company's product descriptions
- **New tools:**
  - `search_sales_policy` (read-only): up to three passages with document, line and similarity, or `abstained: true` with a message telling the model to say the policies don't cover it.
  - `find_products` (read-only): products by meaning, from their descriptions, scoped to the company.
  - `add_policy_document` (admins only): splits a document into one passage per rule, embeds it through the `AI` binding and replaces the previous version in one transaction. Members get a 403. Documents over 12,000 characters, over 40 rules, or with a rule over 1,000 characters get a clear error.
- **Measured retrieval:** `evals/retrieval.json` has 12 questions, 6 per company (5 the policies answer, 1 off-topic). `npm run eval:retrieval` reports found-in-top-three and abstentions, and fails if either drops below `evals/baseline.json`. CI runs it with the test embedder (`.github/workflows/step-08-retrieval.yml`).
- **HNSW indexes** (`db/migrations/0010_vector_indexes.sql`) and `scripts/explain-search.mjs` to see when they are used.

### Why the question and the passages must use the same model

Each embeddings model has its own "map" of meaning. bge-m3 puts "discount above 10%" at one point of its 1,024-dimension space; another model would put the same sentence somewhere unrelated. Cosine distance only means something between two points on the same map. So a question embedded with one model and passages embedded with another would give random distances. That is why the Worker, `npm run embed` and the eval all use bge-m3, and why the test embedder has its own thresholds and its own baseline.

## Retrieval results (the question set)

`npm run eval:retrieval` with the real model (bge-m3), threshold 0.48:

| | Result |
| --- | --- |
| Found in the top three (answerable questions) | **9 of 10** (90%) |
| Correct abstentions (off-topic questions) | **2 of 2** (100%) |
| Lowest best-similarity of an answerable question | 0.524 |
| Highest best-similarity of an off-topic question | 0.447 |

- **The threshold I chose: 0.48.** It sits between the two lines above, with room on both sides. At 0.50 everything still passed, but the weakest right answer (0.524) was too close to it.
- **The one miss:** Indus, "Can we give a customer a better price on hard hats?". The right rule is discounts line 4, "Safety gear is never discounted". bge-m3 doesn't link "hard hats" to "safety gear" strongly enough, so it returned the general discount rules (lines 2, 1 and 5) instead. It didn't abstain, and the answer it would give (needs approval above 5%) is wrong for helmets. The fix belongs in the document, not the threshold: a rule that names its items ("safety gear such as helmets and vests") would be found.
- **The test embedder** (what CI runs) only matches shared words: 6 of 10 found, 1 of 2 abstentions. That is its baseline. CI fails if a change makes either number lower.

### Search by words beside search by meaning

The eval also ranks the 22 sample products for 7 needs: 4 in plain words and 3 product-code questions ("M10", "ISO 46", "950g").

| Method | Expected product in the top three |
| --- | --- |
| By meaning (bge-m3) | 7 of 7 (each one ranked first) |
| By words (every query word in the name or description) | 3 of 7 (only the product codes) |
| Hybrid (reciprocal rank fusion of both) | 7 of 7 |

Hybrid search added nothing here: bge-m3 already ranked every product code first. So I did **not** add search by words. I'd add it if a real catalog with many similar codes (M8, M10, M12) started to miss.

## Indexes, EXPLAIN and cost

`node --env-file=.env scripts/explain-search.mjs --org <id>` runs the search query as `stockroom_app`, inside a transaction with the company set, on the dev branch. With 16 passages:

- **Before the HNSW index:**
  - Postgres finds the company's rows through the primary key (`org_id` comes first), sorts them by distance and keeps the top three: an exact search.
  - Execution time 0.44 ms.
- **After the HNSW index:**
  - The planner still doesn't use it, even with sequential and bitmap scans switched off: it reads the company's 16 rows and sorts them (0.2–0.3 ms).
  - The row-level security condition itself is used as the primary-key lookup.
- **When HNSW starts to matter:** when one company has many thousands of passages. Then sorting every row of the company costs more than walking the index's graph of near neighbours. HNSW is approximate: it can miss a true neighbour.
- **Why the iterative scan:** the index finds the nearest rows of *all* companies, and the company filter (and RLS) runs afterwards. That could leave fewer than three for one company. So the search turns on `hnsw.iterative_scan = strict_order`, which keeps scanning until it has enough of this company's rows.

**Cost per 1,000 passages** (a rule is about 30 tokens with its title):

| | Estimate |
| --- | --- |
| Embedding 1,000 passages with bge-m3 | about 30,000 tokens. At $0.012 per million tokens (1,075 Neurons per million), that is about $0.0004, or about 32 Neurons, well inside the 10,000 free Neurons a day |
| One search | the question, about 15 tokens, so about 0.02 Neurons. The free allowance covers hundreds of thousands of searches a day |
| Storage in Neon | 1,024 float4 numbers is about 4 KB per vector, so about 4 MB per 1,000 passages, plus the text and an HNSW index of similar size: about 8–10 MB per 1,000 passages. The free plan's 0.5 GB holds roughly 50,000 passages |

## Tenant isolation

- Passages, documents and product embeddings sit under the same forced row-level security as every business table. The Worker's role can only insert, update and delete what `add_policy_document` needs.
- Every search runs inside `forTenant` (the company comes from the verified token, never from tool input) and also filters by `org_id`. The query check proves it: each search query gives the same answer as the owner, with RLS bypassed, in a database full of other companies' rows.
- In `test/tenancy/cross-tenant.test.ts`, "search by meaning stays inside the company", company A (shared tier) adds a "zebra code" rule:
  - company B (dedicated tier) asks the same question and never gets it back
  - each company's own seeded rules name the company, and search returns only its own
  - B's dedicated database holds no copy
  - `find_products` returns only the caller's catalog
- The data matrix in `test/security.test.ts` now covers both policy tables. Company B can't insert a document or a passage for A, and an UPDATE or DELETE aimed at A's rows changes 0 rows.

## Run, test, deploy

From this folder, with Node 24:

```bash
npm ci
cp .dev.vars.example .dev.vars          # then set BETTER_AUTH_SECRET (openssl rand -base64 32)
cp .env.example .env                    # NEON_PROJECT_ID, owner URLs of a dev branch, local Hyperdrive strings
npm run typecheck                       # works on a fresh clone too: src/secrets.d.ts declares the secrets
node scripts/eval-retrieval.mjs --test  # the retrieval eval CI runs (test embedder, no network)
npm test                                # needs a signed-in Neon CLI: makes a temporary branch from main,
                                        # migrates it, runs the 97 tests, then deletes the branch
npm run dev                             # local Worker on the dev branch through Hyperdrive's local strings
```

With the real model, which needs `WORKERS_AI_ACCOUNT_ID` and `WORKERS_AI_API_TOKEN` (I pass `npx wrangler auth token` for the one command instead of making a token):

```bash
npm run eval:retrieval                   # bge-m3 numbers in the table above
npm run db:migrate:all                   # migrations 0009 and 0010 on every tenant database
npm run embed -- --org <id> --policies lahore-distributors
npm run embed -- --org <id> --policies indus-industrial --db ENTERPRISE
```

Deploy: `npx wrangler d1 migrations apply DB --remote`, `npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`. Resources of this step only: D1 `learn-mcp-step-08-auth`, KV `learn-mcp-step-08-cache`, Neon branch `step-08` (shared tier `neondb` and dedicated `tenant_enterprise`), and a Hyperdrive config for each of those two databases.

## Live test

4 December 2026, deployed server. In Claude I was User 1 (admin of Lahore Distributors, shared tier). In ChatGPT I tested Lahore first as User 1, then Indus Industrial (dedicated tier) as User 2.

| Prompt | Claude (Lahore) | ChatGPT (Lahore) | ChatGPT (Indus) |
| --- | --- | --- | --- |
| Policy question in my own words | Opened box of tea: only if damaged or expired, photo within 48 hours (returns, line 2; also lines 1 and 5) | New shop paying later: cash on delivery for the first three orders (credit-terms, line 1; also line 3) | |
| 15% off for a regular shop | Not without approval: up to 10% (discounts, line 1), above needs the sales manager (line 2) | | Not without approval: up to 5% (discounts, line 1), above needs the regional director in writing (line 2), +1% for advance payment (line 5) |
| Off-topic: annual leave for salespeople | Abstained: "Your company's policies don't cover this", ask a manager or HR | Abstained: no policy covers it, confirm with HR or a manager | Said no rule covers it and to ask HR. The search returned one unrelated passage (credit-terms, line 1) instead of abstaining, and the model didn't use it |
| Product by meaning | "washing greasy pots": Dish Soap 500ml | "light drink after a meal": Green Tea 25 bags | |

- **Same question, two companies, two answers.** The 15% question got Lahore's 10% rule in Claude and Indus's 5% rule in ChatGPT, each from its own company's policies. That is tenant isolation seen from the outside.
- **ChatGPT and two accounts.** ChatGPT lets one app hold several connected accounts, but it calls the tools as the Primary one and has no way to switch. With both emails connected, it kept answering as User 1 (Lahore). I had to disconnect User 1 from that app so User 2 (Indus) was the only account.
- **The consent page shows once.** My server remembers that a user allowed ChatGPT, so reconnecting signed in silently as the same user. To sign in as someone else, the stored consent had to be removed first.

Screenshots: [claude.png](claude.png) (Lahore) and [chatgpt.png](chatgpt.png) (Indus: the 5% answer and the annual-leave question).

## Reflection

- **What I learned:** I learned to search by meaning for product information and policies, and to answer "I don't know" when nothing matches.
- **What was hard, and how I got past it:** ChatGPT had trouble with user02: it had no reconnect option, so I reinstalled the app and tried again, and it worked.
- **What I will learn next on my own:** Next I will cover the next step, step 9: screens inside the chat.

## Project defence

**Defence video:** https://youtu.be/m4mU4tKHs1Q
