# Step 06: Production Data Tools on Neon: My Notes

**Live MCP URL:** https://learn-mcp-step-06.alishbafatima25.workers.dev/mcp

The step 5 sales server, made ready for real clients. It now:

- reaches Neon through Cloudflare Hyperdrive;
- connects as a least-privilege role that can't skip row-level security;
- has paginated and summarized read tools and one transactional write tool;
- has row-level security forced on every business table;
- has tests that prove company data stays apart, with three planted bugs to show which test catches which.

## What I built

| Tool | What it does | Annotations |
|---|---|---|
| `list_orders` | The company's orders, newest first, one page at a time, filtered by date range, customer (name or email) and product. Returns order number, date, customer, city, lines, units and total. | read-only |
| `get_sales_summary` | Totals (orders, units, revenue) by month, product or customer, plus a grand total. Products and customers are the top N by revenue, and the result says "Top 3 of 16". | read-only |
| `create_order` | A new order for an existing customer, with 1–20 products. Prices come from the catalog. The order, its lines and its new number are saved together or not at all. | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_company_members` | From step 5, now running through `forTenant`. | read-only |

### Pagination (`list_orders`)

- **Keyset (cursor) pagination, not OFFSET.** The page is sorted by `(order_date DESC, order_id DESC)`. The cursor is the sort key of the last row on the page, `{d: date, i: order_id}`, as base64url.
- **The next page asks for rows that come after the cursor:** `(order_date, order_id) < ($6, $7)`. A new order arriving between two pages can't push a row onto the next page twice, as it can with OFFSET.
- **Fetching one row more than `limit`** tells me whether there is a next page, without a second `count(*)` query.
- **The cursor is opaque to the model.** A forged or damaged cursor gets a clear error: "That cursor isn't valid. Call list_orders again without a cursor…". A cursor taken from another company leads only to the caller's own rows, because the cursor is just a position, and the company filter and RLS still apply (tested).
- **`order_id` is an internal key,** so it's removed from the result. The model works with order numbers.
- **Search text is literal:** `%` and `_` in a customer or product search are escaped, so searching for `%` finds nothing instead of everything (tested).
- **Small for the context:** at most 50 orders a page (default 20), one summary row each.

### The write tool (`create_order`)

1. **Zod checks the shape:** a valid email, 1–20 items, each with a product name of 1–100 characters and a whole-number quantity of 1–10,000.
2. **Each product only once.** `order_items`' key is (order, product), so a repeated product is refused with "list it once, with the total quantity".
3. **The customer must exist in my company.** The email match ignores case.
4. **Unknown products are named**, and the error lists the company's own catalog names, so the model can retry.
5. **A lock per company** (`pg_advisory_xact_lock(hashtextextended(org_id, 0))`) means two orders created at the same moment can't both take the same next number. The lock ends with the transaction. A test creates two orders at once and checks the numbers differ.
6. **`unit_price` is copied from `products.list_price` inside the INSERT … SELECT**, never taken from the model. This is the copy kept on purpose from step 5: the order keeps the price of the day it was made, even if the list price changes later.
7. **All of this runs in one `forTenant(..., { write: true })` transaction.** If any line fails, nothing is saved (a test checks the order count after three bad calls).

**Recoverable errors:** a mistake in the input throws `OrderInputError`, which becomes a tool result with `isError: true` and a message the model can act on. Any other failure becomes a generic "the database didn't answer" message.

## Hyperdrive, branches and the two roles

### Why pooling matters for a Worker

A Worker has no long-lived process, so in step 5 each tool call opened a **new** TLS connection to Neon in Singapore and logged in. That took several round trips before the first query.

Hyperdrive keeps warm, pooled connections next to the database. The Worker's `connect()` goes to Hyperdrive inside Cloudflare's network, which is fast, and Hyperdrive reuses one of its open connections to Neon.

The Worker holds **no connection string at all**: it reads `env.HYPERDRIVE.connectionString`, and the real password is stored only in the Hyperdrive config.

### Query caching is OFF

Hyperdrive can cache the results of read queries, keyed on the SQL text and its parameters. Our company isn't in the SQL text: it is set with `set_config('app.tenant_id', …)` earlier in the transaction. So a cache could give company B the answer it cached for company A's identical query.

Caching was disabled when the config was created (`--caching-disabled`), and the analytics confirm it (see "Requests go through Hyperdrive" below).

(Our queries also pass `org_id` as `$1`, so in practice the cache keys would differ. But a safety rule that relies on every query doing that is exactly what row-level security is meant to stop me trusting.)

### Neon branches

| Branch | Used for | How it's reached |
|---|---|---|
| `step-06` | **Production** (created from `step-05`) | Hyperdrive config `6dbc66d0…`, as `stockroom_app`, direct host |
| `step-06-dev` | **Development** (created from `step-06`) | `npm run dev`, through `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` in the git-ignored `.env` |
| `test-<timestamp>` | **Each `npm test` run** (from `main`, expires in 1 hour, deleted at the end) | The test script makes it, migrates it and gives `stockroom_app` a password for that run only |

### Two roles

- **Owner** (`neondb_owner`) runs migrations and the seed script, from the git-ignored `.env`, over the direct (non-pooled) host. It has BYPASSRLS, because Neon creates it in the console.
- **Connector** (`stockroom_app`) is what the Worker uses. It is made in **migration `0006`**, not in the Neon console: a role made in the console or through the API joins `neon_superuser` and gets BYPASSRLS, which skips every policy. It has:
  - `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`;
  - `SELECT` on the five business tables and `staging.flat_sales`, and `INSERT` on `orders` and `order_items`. No UPDATE or DELETE yet, because no tool needs them;
  - no access to the 1NF and 2NF working tables or `schema_migrations`, and it can't create anything (PUBLIC lost CREATE on `public` in Postgres 15);
  - no password in git: `scripts/set-app-password.mjs` (`npm run db:app-password`) sets one per branch.

  Neon's owner can create a role with these attributes but can't change them later (`permission denied to alter role`). So instead of trusting the migration, **a test reads `rolbypassrls`** (and `rolsuper`, `rolcreaterole`, `rolcreatedb`) and fails if any is true.

## Row-level security (`0007`)

On `categories`, `products`, `customers`, `orders`, `order_items` and `staging.flat_sales`:

```sql
ALTER TABLE … ENABLE ROW LEVEL SECURITY;
ALTER TABLE … FORCE ROW LEVEL SECURITY;      -- applies to the table owner too
CREATE POLICY tenant_isolation ON …          -- no TO clause: for all roles
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
```

- **USING** decides which rows a query can see. **WITH CHECK** decides which rows it can write.
- **It fails closed.** `current_setting(…, true)` returns NULL when no company is set, and `org_id = NULL` is never true. So a query outside a transaction that set the company sees nothing and can write nothing.

### The one helper: `forTenant` (`src/db.ts`)

```ts
forTenant(env.HYPERDRIVE.connectionString, caller.orgId, (db) => …, { write })
```

1. It connects through Hyperdrive and runs `BEGIN` (or `BEGIN READ ONLY` for reads).
2. It sets the company with `SELECT set_config('app.tenant_id', $1, true)`. The company is a bind parameter taken from the **verified token** (`caller.orgId`), never from tool input. `true` means it lasts for this transaction only, so a pooled connection never carries one company's setting into the next request.
3. It sets `SET LOCAL statement_timeout = '5s'`.
4. It runs the tool's queries, then `COMMIT`, or `ROLLBACK` on any error.

**Every tool goes through `query()` in `server.ts`, which calls `forTenant`.** Nothing else in `src/` opens a database connection.

**The seed script sets the company too.** It is the owner, which bypasses RLS today, but it is written to be right without that:

1. With the company set to the demo, it copies the demo rows into temporary tables.
2. It switches the company to the target.
3. It deletes and inserts only there.
4. It counts the result in its own read-only transaction as the target company.

Migrations so far only change the schema or move the demo data before RLS existed. A future data migration must set the company the same way.

### Defence in depth

The tool queries **also** filter by `org_id = $1` themselves, and `org_id` is in every primary and foreign key (step 5). RLS is the second guard, not the only one. The planted bug 3 below shows why I want both, and why I need a test for each.

## Closing the gaps RLS doesn't cover (lesson 19.10)

| Gap | What I did | Checked by |
|---|---|---|
| Keys | `org_id` is part of every primary and foreign key, so a row can't point at another company's row | step 5's `describe_schema` test |
| "Not found" messages | A customer that belongs to another company gets **exactly** the same error as one that doesn't exist. The lookup is `WHERE org_id = $1 AND lower(email) = $2`, so the code can't even tell the two apart. Unknown products list only my company's catalog. | Test "answers 'not found' the same way…" compares the two messages after replacing the email |
| Roles that skip RLS | The connector has no BYPASSRLS, and FORCE stops the policies being skipped just because a role owns the table | Role test |
| SECURITY DEFINER functions | None that `stockroom_app` can execute in any schema it can use | Catalog test (`pg_proc.prosecdef`) |
| Views and materialized views | No view that the connector can read unless it is `security_invoker`, and no materialized views (RLS doesn't apply to either) | Catalog test (`pg_class.relkind` and `reloptions`) |
| TRUNCATE | RLS doesn't apply to TRUNCATE, so `0007` revokes it from PUBLIC, `stockroom_app` **and the owner**. The owner could grant it back, but only on purpose, in a migration. | Test reads `has_table_privilege(…, 'TRUNCATE')` for both roles and tries `TRUNCATE orders` as the app |
| Cache | Hyperdrive query caching off | Hyperdrive analytics (below) |
| Logs and errors | Logs hold only `{ orgId, error message }`, never rows or tool input. A Postgres error never reaches the model: it gets a generic message. Input errors carry only what the caller sent or their own catalog. | Code review of `server.ts` |

## Proving it: the data matrix and the query check

### The data matrix (`test/security.test.ts`, lesson 19.12)

Two small test companies, A and B, are created as the owner, plus the 151-order demo company. Then, acting as company B:

- **Every table:** as `stockroom_app` inside `forTenant(B)`:
  - `count(*)` equals B's real row count (checked as the owner);
  - `count(*) WHERE org_id <> B` is 0;
  - asking for A's and the demo's rows by name (`WHERE org_id = ANY(…)`) returns 0.
- **Every writable table:** inserting an `orders` row and an `order_items` row with A's `org_id` is refused with "new row violates row-level security policy". UPDATE and DELETE on the other tables are refused with "permission denied". A still has exactly 2 orders.
- **Every tool:**
  - `list_orders` returns exactly B's two orders;
  - searching for a demo customer ("Karachi") or a demo product ("Basmati") finds nothing;
  - `get_sales_summary` totals exactly B's 2 orders, 6 units and 2,400 for each of month, product and customer;
  - `describe_schema` counts B's rows;
  - `answer_business_question` and `compare_designs` see only B's customer;
  - a cursor from the demo company leads only to B's rows;
  - `create_order` with a demo product name is refused, and the error lists only B's catalog.
- **Fail closed:** with no company set, every table shows 0 rows, and an insert is refused.

### The query check (`test/query-check.test.ts`)

**Every tool query function runs twice for the same company:**

1. as the Worker does: `stockroom_app` in `forTenant`, with RLS on;
2. as the owner, which **bypasses** RLS, on the test database full of other companies' rows. These runs are always rolled back.

The results must be equal. A query that filters by company itself gives the same answer both ways. One that forgets `org_id = $1` returns other companies' rows when RLS isn't there to hide them.

It covers:
- `describeSchema` and `hasSalesData`;
- all 10 questions and all 6 comparisons;
- `listOrders`: plain, filtered, and page 2;
- `salesSummary` for each grouping;
- `createOrder`: it must give the next number, `SO-1003`, and must still refuse another company's customer.

A first test lists every exported function in `src/sales.ts` and `src/orders.ts` that takes `(db, orgId)`. It fails if a new one is added without being added to the check.

### The three planted bugs

I planted each bug, ran the tests and saved the output in `planted/`, then removed the bug. Afterwards all 56 tests passed again.

| Planted bug | Data matrix | Query check | Output |
|---|---|---|---|
| **1. `WITH CHECK (true)`** on `orders` and `order_items` (temporary migration `0008`) | **Caught.** "company B can't write a row for company A" failed with `promise resolved "Result{ command: 'INSERT' }" instead of rejecting`, so B wrote a row into A. "Fails closed" and the policy catalog check also failed. | not needed | `planted/bug1-with-check-true.txt` (3 failed, 8 passed) |
| **2. A query outside `forTenant`** (`list_orders` on a raw Hyperdrive connection with no company set) | **Caught.** "every tool: company B sees exactly its own data" failed with `expected [] to deeply equal ['SO-1002', 'SO-1001']`. The query failed closed, so the bug shows up as missing data, not leaked data. | not needed | `planted/bug2-outside-fortenant.txt` (1 failed, 10 passed) |
| **3. A tool query with no `org_id` filter** (`listOrders`' `WHERE o.org_id = $1` replaced by `WHERE $1 IS NOT NULL`) | **Not caught: all 11 tests passed.** RLS still hid A's and the demo's rows, so every answer was right. | **Caught.** "list_orders and get_sales_summary" failed: as the owner, `listOrders` returned 50 orders from other companies, where the Worker saw only this company's. | `planted/bug3-no-org-filter.txt` (1 failed, 14 passed) |

**Which check catches which bug:**

- **The data matrix tests the *policies and the plumbing*.** It acts through the real role and the real tools, so it catches a policy that lets a write through (bug 1) and a query that never set the company (bug 2).
- **It can't see a query that is only correct *because of* RLS (bug 3).** The answers are right, so there is nothing to see. That bug is one policy change or one BYPASSRLS role away from a leak.
- **The query check takes RLS away on purpose,** so it tests the queries themselves.

Each check covers a different layer, and together they cover both.

## Run, test, deploy

```bash
npm install
cp .dev.vars.example .dev.vars   # new BETTER_AUTH_SECRET
cp .env.example .env             # NEON_PROJECT_ID, owner URL (step-06-dev), app password, local Hyperdrive string
npm run db:migrate               # owner, direct host
npm run db:app-password          # sets stockroom_app's password on that branch
npm run dev                      # local Worker; Hyperdrive binding → .env's local string (stockroom_app, dev branch)
npm test                         # temporary Neon branch, migrations, app password, 56 tests, branch deleted
npm run deploy
```

**Deploying (done 3 Dec 2026):**

1. Migrations `0006` and `0007` were applied to `step-06` as the owner.
2. The app password was set and stored only in Hyperdrive:
   `npx wrangler hyperdrive create learn-mcp-step-06 --connection-string="postgresql://stockroom_app:<password>@<direct host>/neondb?sslmode=require" --caching-disabled`
3. `npx wrangler d1 migrations apply DB --remote`, then `npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`.
4. The Worker's only secret is `BETTER_AUTH_SECRET`. It has **no `DATABASE_URL`**: Neon is reached only through the `HYPERDRIVE` binding.
5. After my account signed in, I copied the sample data into my company:
   `npm run db:seed -- --org <my company id>` (with `DATABASE_OWNER_URL` pointing at `step-06`). That gave 11 customers, 16 products and 151 orders.

**Requests go through Hyperdrive:**

- **The binding:** the deploy output lists `env.HYPERDRIVE (6dbc66d00ece4ef1b21bac45ca103be2) Hyperdrive Config`, and the code has no other way to reach Neon.
- **The analytics:** Hyperdrive's analytics for that config (Cloudflare dashboard → Hyperdrive → learn-mcp-step-06 → Metrics, or the GraphQL dataset `hyperdriveQueriesAdaptiveGroups`) showed, after testing in Claude and ChatGPT:

  | cacheStatus | queries |
  |---|---|
  | `transaction` | 29 |
  | `disabled` | 7 |
  | `uncacheable` | 4 |

  All 40 were `complete`, and **none were served from a cache**.

**Tests (56, all passing):**

| File | Tests | Covers |
|---|---|---|
| `security.test.ts` | 11 | Connector role, rights, RLS on every table, fail closed, TRUNCATE, SECURITY DEFINER and views, identical not-found, data matrix |
| `query-check.test.ts` | 4 | Every tool query is the same with RLS bypassed |
| `orders.test.ts` | 8 | Paging through all 151 demo orders exactly once, filters, literal `%`, forged cursor, summaries adding up, create_order (prices, atomic, validation, simultaneous orders) |
| `sales.test.ts` | 11 | Step 5 migrations and tools, plus the tool list and annotations |
| `auth.test.ts` and `oauth-flow.test.ts` | 22 | Sign-in, tokens, roles, tenants (from steps 4 and 5) |

## Prompts to try in Claude and ChatGPT

- "Using my Stockroom step-06 sales connector: show me our 5 most recent orders, then the next page of 5."
- "List Karachi Foods' orders that included Basmati Rice in 2026."
- "Summarize our sales by month for 2026, then show our top 5 products by revenue."
- "Now create an order for Karachi Foods (orders@karachifoods.pk): 2 x Basmati Rice 5kg and 5 x Cooking Oil 1L, dated today."
- To see the identical not-found error: "Create an order for someone@nowhere.pk: 1 x Basmati Rice 5kg."

## Screenshots

- **`claude.png`** (Claude): paging through orders (page 1, then the cursor's page 2), then **SO-1152** created for Karachi Foods at catalog prices, 2 × 2,600 + 5 × 610 = 8,250.
- **`chatgpt.png`** (ChatGPT): paging through orders, where the first row is **SO-1152**, the order just made in Claude, so both apps share one production database. Then **SO-1153** created for Lahore Mart, 3 × 2,600 + 10 × 610 = 13,900.
- **`chatgpt-approval.png`:** ChatGPT asked "Allow ChatGPT to use learn-mcp-step-06?" before running `create_order`, because the tool is marked `readOnlyHint: false`. The read tools ran without asking. I clicked **Allow once** myself.

The sidebars, with my name and account, are cropped out of all three.

## Checklist

- [x] Code in `step-06-neon-production/`; no secrets committed (`.dev.vars.example` and `.env.example` only)
- [x] Deployed; the `/mcp` URL works
- [x] RLS forced on every business table; connector role has no BYPASSRLS; data matrix and query check pass and caught each planted bug
- [x] Works in Claude: `claude.png`
- [x] Works in ChatGPT: `chatgpt.png`
- [x] Reflection (below) written in my own words
- [x] Committed, tagged `step-06-done`, pushed
- [x] Form updated to Step 06

## Reflection

- **What I learned:** I learned production tools: ordering, and row-level security.
- **What was hard, and how I got past it:** The hard part was working on security, so I broke security on purpose to test it. The tests caught 2 of the breaks, and the 3rd was blocked by the database.
- **What I will learn next on my own:** Next I will cover the next step, step 7: multi-tenancy.
