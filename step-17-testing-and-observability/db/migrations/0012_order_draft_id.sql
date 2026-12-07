-- 0012: which draft an order came from (step 11), so submitting the same
-- draft twice makes ONE order. Works in every tenant database, shared or
-- dedicated (npm run db:migrate:all).
--
-- submit_draft saves the order in Neon first and only then clears the draft
-- in the user's Durable Object. If the clear fails (a dropped connection),
-- the draft is still there and the user retries: create_order then finds the
-- order already saved for that draft_id and returns it instead of adding a
-- second one. Orders made with create_order directly have no draft (NULL).
--
-- The company is part of the key, like every other key in these tables. The
-- existing INSERT grant on orders covers the new column; row-level security
-- on orders already applies to it.

ALTER TABLE orders ADD COLUMN draft_id uuid;

CREATE UNIQUE INDEX orders_org_draft_key ON orders (org_id, draft_id) WHERE draft_id IS NOT NULL;
