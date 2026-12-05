-- 0010: HNSW vector indexes (book lesson 19.14).
--
-- Without an index, a search reads every passage of the company (found by
-- the primary key, which starts with org_id) and sorts them by distance: an
-- exact search, and at this size (tens of passages per company) the fastest
-- one. EXPLAIN shows the planner still picks that plan with these indexes
-- (scripts/explain-search.mjs).
--
-- HNSW matters once a company has many thousands of passages: it walks a
-- graph of near neighbours instead of sorting every row, much faster, at the
-- cost of exactness (it may miss a true neighbour; ef_search trades speed for
-- recall). Because every search also filters by company (and row-level
-- security adds the same filter), the search turns on pgvector's iterative
-- index scan (src/search.ts), so the index keeps scanning until it has
-- found enough of THIS company's rows instead of returning too few.
--
-- vector_cosine_ops: the index is built for <=>, the operator the queries use.

CREATE INDEX policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_hnsw ON products USING hnsw (description_embedding vector_cosine_ops);
