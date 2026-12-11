# Step 05: Relational Databases and Normal Forms with Neon: My Notes

**Live MCP URL:** https://learn-mcp-step-05.alishbafatima25.workers.dev/mcp

The step 4 server (OAuth sign-in, companies and roles in D1) now has a real business database: **Neon Postgres**. A year of sales arrives as a messy flat spreadsheet. The migrations take it through 1NF, 2NF and 3NF into five tables, each owned by a company. Three read-only tools let Claude and ChatGPT explore the design, answer business questions and show what the flat design got wrong. The KV notes tools and the `NOTES` binding are gone. Deployed 3 Dec 2026.

## What I built

| Piece | Where | What it does |
| --- | --- | --- |
| Neon project `learn-mcp` | Singapore (`aws-ap-southeast-1`), Postgres 18 | Branch `main` (empty, the parent for test branches), `step-05` (this step, deployed), `step-05-dev` (to experiment on) |
| Read-only database user | `stockroom_reader` | The Worker connects as a user that can only `SELECT`, over the **pooled** connection |
| Migrations | `db/migrations/0001…0005`, `npm run db:migrate` | Numbered SQL files applied once, in order, each in a transaction, recorded in `schema_migrations`. They run as the owner over the **direct** connection |
| Flat spreadsheet | `0001_staging_flat_sales.sql` (made by `scripts/generate-flat-sales.mjs`) | 362 rows, 151 orders, Dec 2025 to Nov 2026, as a distributor's spreadsheet would have it |
| 1NF, 2NF, 3NF | `0002`, `0003`, `0004` | One migration per normal form (walkthrough below) |
| Copy into my company | `npm run db:seed -- --org <id>` | Copies the demo company's data into a real company so a signed-in account sees it |
| Tools | `src/server.ts`, `src/sales.ts` | `describe_schema`, `answer_business_question` (10 named questions), `compare_designs` (6 comparisons), plus `list_company_members` from step 4 |
| Database access | `src/db.ts` | node-postgres (`pg`), one connection per call, a `READ ONLY` transaction, a 5-second statement timeout and an error listener on the client |

Auth stays in D1 (a new database for this step, `learn-mcp-step-05-auth`). Business data lives only in Neon.

## Tables, rows and keys (with what we created)

- A **table** holds one kind of thing: `customers` holds customers. A **row** is one of them, such as Karachi Foods.
- A **primary key** identifies one row. In `customers` it is `(org_id, customer_id)`, so the company is part of the key.
- A **foreign key** points to a row in another table. `orders (org_id, customer_id)` points to `customers (org_id, customer_id)`, so every order belongs to a real customer *of the same company*.
- **One-to-many:** one customer has many orders, and one category has many products.
- **Many-to-many:** orders and products. One order has many products and one product is in many orders, so `order_items` sits between them with a key of `(org_id, order_id, product_id)`.

## The flat spreadsheet and its anomalies

`staging.flat_sales` has one row per order line. The customer's name, email and city, and the product's name, category, category tax rate and price, are repeated on every row. Every column is text, as it was in the spreadsheet.

```text
order_number | customer_name        | customer_city | product                                            | unit_price               | quantity
SO-1008      | Lahore Mart Pvt Ltd  | Lahore        | Chakki Atta 10kg; Black Tea 950g; Daal Masoor 1kg  | 1450.00; 1700.00; 420.00 | 1; 1; 8
```

The three anomalies, each shown with a query on the dev branch:

**Update anomaly:** a fact changes but only some copies are updated.

```sql
SELECT customer_email, array_agg(DISTINCT customer_city)
FROM staging.flat_sales GROUP BY customer_email
HAVING count(DISTINCT customer_city) > 1;
-- orders@karachifoods.pk | {Hyderabad, Karachi}    (71 rows to keep in step)
```

Karachi Foods moved to Hyderabad in August, but only the new rows say so. Lahore Mart is also spelled two ways ("Lahore Mart" and "Lahore Mart Pvt Ltd").

**Insert anomaly:** you can't record a fact until an unrelated fact exists.

The distributor started stocking Jasmine Rice 5kg, but nobody has bought it yet. The sheet can't hold a product without a sale, because every row needs an order number, a customer and a quantity. The only way to list it is a fake sale.

**Delete anomaly:** deleting one fact destroys another.

```sql
SELECT count(*) FROM staging.flat_sales WHERE customer_name = 'Gwadar Fresh';   -- 5
-- DELETE those 5 rows (say, the orders were cancelled) and Gwadar Fresh's
-- email and city are gone too: the customer existed only through its orders.
```

## Normalizing, one form at a time

### First normal form (1NF): one value per cell, no repeating groups

- **Broken by:** `product`, `category`, `category_tax_rate`, `unit_price` and `quantity`. Five rows hold a list such as `"Chakki Atta 10kg; Black Tea 950g; Daal Masoor 1kg"`.
- **Why it matters:** SQL can't add up `"1450.00; 1700.00; 420.00"`. A plain `SUM` over the sheet finds **3,125,000** of revenue when the real total is **3,219,810**. Those five orders are invisible.
- **Migration `0002`:** `staging.sales_1nf` splits each list into one row per product with `unnest(string_to_array(...))`, which walks the five lists side by side. Each cell now has one value, so the columns become real types (`numeric`, `integer`) with `CHECK`s. 362 rows became 370.
- **Key:** an order has each product at most once, so the key is `(org_id, order_number, product)`.

### Second normal form (2NF): every column depends on the whole key

The 1NF key has two parts: the order and the product.

- **Broken by:**
  - `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `order_number` (part of the key).
  - `category` and `category_tax_rate` depend only on `product` (the other part). Repeated on every sale, two rows file Cooking Oil 1L under "Grocery" instead of "Oils & Ghee".
- **Stays:** `quantity` and `unit_price` depend on the whole key, because they describe this product *in this order*.
- **Migration `0003`:** one table per part of the key:
  - `staging.orders_2nf` (key `order_number`)
  - `staging.products_2nf` (key `product`)
  - `staging.order_lines_2nf` (key `order_number, product`, with foreign keys to both)
- **Where copies disagreed, I kept the value most rows agree on** (`mode()`), so Cooking Oil stays in "Oils & Ghee".

### Third normal form (3NF): no column depends on another non-key column

- **Broken by two transitive dependencies:**
  - `orders_2nf`: order → `customer_email` → `customer_name`, `customer_city`. Name and city describe the customer, not the order, so they still repeat on every order and still disagree (Karachi or Hyderabad).
  - `products_2nf`: product → `category` → `category_tax_rate`. The sales-tax rate describes the category. One row gave Beverages 17% instead of 18%.
- **Migration `0004`:** the final tables in `public`:
  - `customers` gets its own table, and `orders` keeps only `customer_id`.
  - `categories` gets its own table with `tax_rate`, and `products` keeps only `category_id`.
- **Choices when moving the data:**
  - A customer keeps its **most common name** and its **latest city** (Karachi Foods → Hyderabad).
  - A category keeps its **most common tax rate**.
  - A product's `list_price` is its **latest sale price**.
- **Now the anomalies are gone:**
  - Moving a customer updates one row.
  - Jasmine Rice 5kg and Green Tea 25 bags exist in `products` with no sale (migration `0004` adds them).
  - Deleting an order (`ON DELETE CASCADE` removes its lines) leaves the customer in `customers`.

### The copy kept on purpose

`order_items.unit_price` repeats a price that also sits in `products.list_price`, which looks like a 3NF break. It isn't the same fact. `list_price` is **today's** price; `unit_price` is the price **agreed on that day**. Basmati Rice 5kg went from 2,400 to 2,600 in July. If order lines looked the price up from `products`, every invoice from before July would silently change. The `price_changes` question shows this.

### Constraints that enforce the rules

- **NOT NULL** on every column.
- **CHECK:**
  - `quantity > 0`, and prices `>= 0`.
  - `0 <= tax_rate < 1`.
  - Emails stored in lower case, with an `@`.
  - Sensible name lengths.
- **UNIQUE:**
  - `(org_id, email)` for customers.
  - `(org_id, name)` for products and categories.
  - `(org_id, order_number)` for orders.
- **Primary and foreign keys all start with `org_id`** (book lesson 19.7). A foreign key like `(org_id, customer_id) → customers (org_id, customer_id)` means an order *cannot* point at another company's customer, even by mistake. The database refuses it.

## ER diagram

```mermaid
erDiagram
  categories ||--o{ products : "groups"
  customers ||--o{ orders : "places"
  orders ||--|{ order_items : "contains"
  products ||--o{ order_items : "sold as"
  categories {
    text org_id PK
    int category_id PK
    text name
    numeric tax_rate
  }
  products {
    text org_id PK
    int product_id PK
    int category_id FK
    text name
    numeric list_price
  }
  customers {
    text org_id PK
    int customer_id PK
    text name
    text email
    text city
  }
  orders {
    text org_id PK
    int order_id PK
    text order_number
    int customer_id FK
    date order_date
  }
  order_items {
    text org_id PK
    int order_id PK
    int product_id PK
    int quantity
    numeric unit_price
  }
```

## The tools

| Tool | Input | What it does |
| --- | --- | --- |
| `describe_schema` | none | Tables, columns, keys and checks, read from Postgres's own catalog, plus my company's row counts and the ER diagram |
| `answer_business_question` | `question` (one of 10), optional `from`/`to` dates, `limit` | `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category` (with sales tax), `revenue_by_city`, `average_order_value`, `repeat_customers`, `inactive_customers`, `price_changes`, `products_never_sold` |
| `compare_designs` | `comparison` (one of 6) | Same question on the flat sheet and the normalized tables: `customer_details`, `product_categories`, `category_tax_rates`, `total_revenue`, `customer_count`, `revenue_by_city`, each naming the normal form that fixes it |

**Never SQL from the model.**
- Every query is fixed in `src/sales.ts`. The model only picks a name from an enum and fills typed, validated parameters (dates as `YYYY-MM-DD`, limit 1–20).
- `$1` is always the company from the verified token. No tool takes SQL, a company or a user as input, and a test checks the schemas for that.

## Tenant isolation decisions

- **The company comes only from the verified token** (`org_id`, chosen at sign-in in step 4). Membership and role are re-read from D1 on every request.
- **Every query filters by `org_id = $1`**, and the company is part of every key, so joins can't cross companies.
- **A company with no data gets "no sales data", never someone else's.** A test asks all 10 questions and all 6 comparisons as a user of a new company and checks that every one comes back empty.
- Step 6 adds row-level security, so the database itself enforces this even if a query forgets the filter.

## Security review

- **Least privilege in the database:**
  - The Worker's user, `stockroom_reader`, can only read. Tested: `INSERT`, `DROP TABLE` and reading `schema_migrations` are all refused.
  - Queries also run in a `READ ONLY` transaction with a 5-second statement timeout.
- **Two connection strings, two places:**
  - The Worker's read-only, pooled string is a Wrangler secret (`DATABASE_URL`) and is in `.dev.vars` locally.
  - The owner's direct string, for migrations only, is in `.env`.
  - Both files are git-ignored, and only `.dev.vars.example` and `.env.example` are committed.
- **Connection errors:** every `pg` client has an `error` listener, so a dropped connection is logged rather than crashing the request. Database failures become a readable tool error, and the details go only to the logs.
- **TLS:** `sslmode=verify-full`. I removed `channel_binding=require` from the strings, because the Workers TLS socket can't do channel binding.

## Run, test, deploy

```powershell
cd step-05-relational-databases
npm install
copy .env.example .env              # NEON_PROJECT_ID + owner's direct URL (step-05-dev)
copy .dev.vars.example .dev.vars    # auth secret + reader's pooled URL (step-05-dev)
npx wrangler d1 migrations apply DB --local
npm run db:migrate                  # Neon migrations on the dev branch
npm run typecheck
npm test                            # 34 tests
npm run dev
```

**`npm test` uses a real database it owns:**
1. It creates a temporary Neon branch from `main`, set to expire in an hour.
2. It applies every migration, so each run also proves the migrations work on a fresh database.
3. It runs the tests inside the Workers runtime as the read-only user.
4. It deletes the branch.

A mock couldn't catch a wrong SQL statement. (Vite has to pre-bundle `pg` for the Workers test runner; see `vitest.config.ts`.)

**Deploying** (done 3 Dec 2026):

```powershell
$env:DATABASE_OWNER_URL = "<owner's direct URL for branch step-05>"; npm run db:migrate
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put DATABASE_URL         # reader's pooled URL for branch step-05
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
npm run db:seed -- --org <my company id>     # after signing up, so my account sees data
```

**Tests (34):**
- `test/sales.test.ts`:
  - The migrations keep every sale (1NF total = normalized total; orders and lines match).
  - The Worker's user can't write.
  - Four read-only tools take no SQL, company or user.
  - Every key includes `org_id`.
  - The 12 months add up to the total.
  - Date filters and limits work.
  - The price change, the lapsed customer and the never-sold products are found.
  - Unknown questions are refused.
  - Each `compare_designs` result is checked.
- `test/auth.test.ts`:
  - The step 4 tests.
  - A new company sees no sales for any question.
  - One person in two companies gets each company's own data.
  - A token for a company the user isn't in gets 403.
- `test/oauth-flow.test.ts`: the whole connector sign-in, ending with `describe_schema`.

## Prompts to try in Claude and ChatGPT

1. "Explain how my sales database is designed. Draw the ER diagram."
2. "What was our revenue each month, and which month was best?"
3. "Who were our top 3 customers last month?"
4. "Which products have changed price, and why does each order line keep its own price?"
5. "Why did the old spreadsheet give Karachi Foods two different cities?"

## Screenshots

- `claude.png`: in Claude (only the step 05 connector on), asked to explain the design, list the top 3 customers for November 2026 and say why the old sheet gave Karachi Foods two cities. Claude drew the ER diagram, answered Karachi Foods (68,750), Peshawar Traders (49,960) and Multan General Store (35,210), and explained the update anomaly and the 3NF fix.
- `chatgpt.png`: in ChatGPT, signed in to the same account, asked for monthly revenue and price changes. It listed all twelve months (best: June 2026, 365,860), found Basmati Rice 5kg's change from 2,400 to 2,600, and explained why each order line keeps its own price.

Both answers match the database. My company got the sample data with `npm run db:seed` after I created my account; the sidebars, with my name, are cropped out.

**Something I noticed while testing:** the Worker logged "Postgres connection error: This socket has been closed" after every call. Each query had succeeded, and the message came from the driver reporting our own `end()`. `src/db.ts` now ignores errors once we are closing the connection, so real dropped connections still stand out.

## Known limits

- One connection to Neon per tool call (no pooling in the Worker yet); step 6 adds Hyperdrive.
- Tenant isolation is enforced by the queries and the keys; row-level security comes in step 6.
- No write tools yet; the data comes from the migrations and the seed script.

## Checklist

- [x] Fork synced with the bootcamp repo
- [x] Code in `step-05-relational-databases/`; type-check and 34 tests pass
- [x] No secrets committed (`.dev.vars.example` and `.env.example` only, no Neon connection string)
- [x] Deployed; live URL at the top
- [x] Migrations run cleanly on a fresh Neon branch (every `npm test` does it)
- [x] 1NF, 2NF and 3NF walkthrough and ER diagram (above)
- [x] Works in Claude: `claude.png`
- [x] Works in ChatGPT: `chatgpt.png`
- [x] Reflection (below) written in my own words
- [x] Committed, tagged `step-05-done`, pushed
- [x] Form updated to Step 05

## Reflection

- **What I learned:** I connected a real business database, Neon, with a messy one-year sales sheet, and worked on cleaning it.
- **What was hard, and how I got past it:** I found organizing it hard, but I did it step by step: 1NF, then 2NF, then 3NF.
- **What I will learn next on my own:** Next I will cover the next step, step 6: production tools and row-level security.
