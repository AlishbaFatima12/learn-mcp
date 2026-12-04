# TENANCY.md: how Stockroom keeps companies apart

Decision record for step 7 of the learn-mcp bootcamp. It covers the three ways to keep tenants' data apart, the choice this server makes, every place the server touches company data, the limits we know about, and the results of the cross-tenant test suite.

## 1. The three isolation models

| | Shared schema + row-level security | Schema per tenant | Database (or Neon project) per tenant |
| --- | --- | --- | --- |
| **How it works** | One set of tables. Every row has `org_id`. Postgres policies show and accept only the rows of the company set for the transaction (`app.tenant_id`). | Each company gets its own Postgres schema (`tenant_123.orders`), all in one database. The app sets `search_path` per company. | Each company gets its own database (same Neon branch, or its own Neon project with its own compute and storage). The app picks the connection per company. |
| **Isolation** | Logical. It relies on every policy being right, the app role having no `BYPASSRLS`, and the company being set per transaction. One bad policy or one privileged role leaks everything. | Better than RLS against a missing `WHERE`, but every query depends on `search_path`. One unqualified name or a mistake in setting it reads another tenant's tables. Same roles, same server. | Strongest. Another company's rows aren't in the database at all, so a query can't reach them whatever it says. A separate Neon project also separates compute, storage, region and credentials. |
| **Cost** | Lowest. One database, one compute and one Hyperdrive config for everyone, and it scales to zero when idle. | Low money cost, but each schema adds catalog objects. Thousands of schemas slow down `pg_dump`, migrations and the planner. | Highest. One database per company on a branch is cheap, but a Neon project per company has its own compute (and cold starts). Each one also needs its own Hyperdrive config and its own migration run. |
| **Migrations** | Run once. | Run once per schema; a failure halfway leaves tenants on different versions. | Run once per database. Needs a script that runs every database in turn and stops at the first failure (`npm run db:migrate:all`). |
| **Noisy neighbours** | One heavy company slows everyone: same compute, same connection pool. The 5-second statement timeout limits the damage. | Same as shared: one compute. | None with a project per company (own compute and autoscaling limits). A database on the same branch still shares the compute. |
| **Backups and restore** | One backup holds everyone, so restoring one company means restoring to a branch and copying only its rows back. | Can dump and restore one schema. | Restore one company on its own (Neon instant restore per branch or project), without touching anyone else. |
| **Compliance** | "Your data is in a table with other companies' data" can be hard to sell to regulated buyers. One region for everyone. | Not much better than shared in an audit. | Easy to explain and prove. A project per company can be put in the region the customer needs, and deleted completely when they leave. |
| **Onboarding** | Insert one row. Instant. | Create a schema and run migrations. Seconds. | Create a database or project, migrate it, add a Hyperdrive config and a binding, then deploy. Minutes, and an operator does it. |

## 2. The decision

- **Most companies: shared schema with row-level security.** This is the shared tier. It's cheap, instant to onboard and has one migration path. Step 6 already gives it RLS that is forced on every business table, a connector role without `BYPASSRLS`, and the company set per transaction with `set_config(..., true)`. On top of RLS, every query also filters by `org_id` itself, so there are two walls.
- **Enterprise tier: a dedicated Neon database.** This is the dedicated tier. The company's rows live in their own database (`tenant_enterprise`), reached through its own Hyperdrive config and binding (`HYPERDRIVE_ENTERPRISE`). The same migrations and the same RLS policies run there too, so the dedicated database is a third wall, not a different code path. The tools never know which tier they are on.
- **Not schema per tenant.** It costs nearly as much work as a dedicated database: per-tenant migrations, plus `search_path` bugs that RLS would have caught. It still shares the compute, so it doesn't win the enterprise deal either.

**Where the tier lives.** The D1 `tenant` table holds the tier and binding of each company that isn't on the default tier (`migrations/0002_tenants.sql`). A company with no row is shared. A check constraint makes `shared` have no binding and `dedicated` name a `HYPERDRIVE_*` binding. The tenant module reads the tier together with the membership, in one query per request.

**The router fails closed.** In `src/db.ts`, `tenantDatabase()` is the one place a tenant context becomes a database. A dedicated company whose binding is missing, misspelled, or names anything other than a `HYPERDRIVE_<NAME>` binding gets an error. It never falls back to the shared database.

**What our dedicated tier is not (yet).** Ours is a separate database on the same Neon branch as the shared one. That gives data separation, a separate restore, deletion as one `DROP DATABASE`, and its own Hyperdrive pool. It does **not** give its own compute, region or noisy-neighbour isolation. For a customer who needs those, the same router takes a binding to a Hyperdrive config that points at a separate Neon project. That needs no code change: only a new config, a new binding, and `DATABASE_OWNER_URL_<NAME>` for the migration script.

## 3. Where the tenant context comes from

`src/tenant.ts` resolves the tenant context `{ orgId, userId, role, tier, databaseBinding, requestId }` once per request, in `src/index.ts`, before the MCP server is built:

1. **The company comes from the verified token.** That is the `org_id` claim, written by Better Auth from the company the user chose on the sign-in page. A token speaks for one company for its whole life. To work in another company, the user reconnects and chooses it (`list_my_companies` tells them how).
2. **Membership and role are re-read from D1 on every request** (one query, `member LEFT JOIN tenant`).
   - A removed member gets a 403 on their next request, even with an unexpired token.
   - A demoted admin gets `Forbidden (403)` from admin tools on their next call.
3. **No tool, resource or prompt takes a company or user ID.** A test checks every tool's input schema. Extra arguments such as `org_id` are dropped by the Zod schemas.

**The company picker.** A user in several companies is asked which company on every new connection. They are not asked again on the continuation right after choosing, so the picker can't loop. That decision is `shouldPickCompany()` in `src/auth-config.ts`, which has unit tests.

## 4. Every place the server touches company data

| Place | What it touches | How it gets the tenant |
| --- | --- | --- |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `get_order` | Neon business tables | `withTenantDb(env, tenant, …)`: router, then `forTenant` (RLS on, company set for the transaction), and every query also has `org_id = $1` (the query-check test proves this) |
| `create_order` | Neon `orders`, `order_items` | Same, in a write transaction. Customer and product lookups are filtered by company. |
| `get_company_settings`, `update_company_settings` | Neon `company_settings` (RLS forced, USING and WITH CHECK), Workers KV | DB through `withTenantDb`. KV key `org:<orgId>:settings` built with `tenantKey()`, never from input. The cached copy is deleted after every update. |
| `list_orders`, `get_sales_summary` (settings part) | KV settings cache | Same `tenantKey(tenant, "settings")` |
| `list_company_members`, `invite_member`, `remove_member` | D1 `member`, `user`, `invitation` | `WHERE organizationId = tenant.orgId`. Writes go through Better Auth's adapter, filtered by company. Admin only. |
| `list_my_companies` | D1 `member`, `organization` | `WHERE userId = tenant.userId`. Returns names and roles only, no IDs. |
| `/accept-invitation` page | Better Auth `accept-invitation` | Better Auth checks the invitation is pending and unexpired, the signed-in user's email matches, and it's verified |
| Resources and prompts | none | This server has none (from step 6). A test checks a guessed resource URI is refused. |
| Logs | `console.error` in `guarded()` and the pg error listener | Logs only `{ orgId, tier, requestId, error message }`, never rows or tool input |
| Later steps | Durable Objects, queues, Workflows | `tenantObjectName()` and `TenantEnvelope` are ready, with unit tests. Handlers will re-check membership before acting. |

## 5. Per-company settings (lesson 19.11)

`company_settings` (`db/migrations/0008_company_settings.sql`) holds each company's currency, the month its fiscal year starts and its large-order threshold. It lives in the company's own tenant database, so dedicated companies keep it in theirs. `list_orders` uses the threshold to flag large orders, and `get_sales_summary` shows the currency. That gives per-company rules without per-company code.

**Caching and its limit.** Reads go through KV (5-minute TTL). An update writes to Neon first, then deletes the KV key, so the next read in that location is fresh. KV is eventually consistent, though: another Cloudflare location may still serve the old copy for up to about 60 seconds. That is acceptable for display settings like these. It would not be acceptable for limits that must be exact (those move to Durable Objects in step 11).

## 6. Invitations and the email-verification limit

`invite_member` (admin only) creates a pending invitation through Better Auth's adapter and returns a link (`/accept-invitation?id=…`). **The server sends no email**, so whoever holds the link could try it. That's why `requireEmailVerificationOnInvitation: true` is set: Better Auth accepts only for a signed-in user whose email matches the invitation **and is verified**.

The limit: this server has no email sender yet, so sign-up never verifies anyone's email. Until it does, an operator marks a person's email as verified after checking it some other way:

```powershell
npx wrangler d1 execute DB --remote --command "UPDATE user SET emailVerified = 1 WHERE email = 'person@example.com'"
```

Without that step, invitations can't be accepted at all. That fails closed: nobody joins a company by guessing or forwarding a link. Adding an email provider (or SSO, which verifies email at the identity provider) removes the manual step.

## 7. A company's life (lesson 18.14)

- **Comes in.** It signs up and gets a shared-tier company automatically (Better Auth's first sign-in hook), with default settings until an admin changes them.
- **Upgrades to enterprise.** An operator:
  1. creates the database (`neon databases create`) and a Hyperdrive config for it with caching off,
  2. adds the binding to `wrangler.jsonc` and `DATABASE_OWNER_URL_<NAME>` to `.env`,
  3. runs `npm run db:provision-dedicated -- --org <id> --db <NAME>`, which migrates it and deletes every other company's rows,
  4. copies the company's rows over,
  5. inserts `('dedicated', 'HYPERDRIVE_<NAME>')` into the D1 `tenant` table, deploys, and deletes the rows from the shared database.
- **Changes.** Admins invite and remove members, change roles and change settings. Removal and demotion take effect on the next request.
- **Leaves.**
  - Shared tier: delete its rows from every business table (as the owner), its KV keys (`org:<id>:*`) and its D1 organization (members and invitations cascade).
  - Dedicated tier: `DROP DATABASE`, delete its Hyperdrive config and binding, and delete the `tenant` row.

  Neon's history keeps deleted data until the restore window passes, and that has to be in the contract.

## 8. Results of the cross-tenant test suite

`npm test` (4 December 2026) passed **91 of 91 tests in 8 files** (6.4 minutes).

How each run works:
- It creates a temporary Neon branch with two databases: the shared `neondb`, and `tenant_dedicated`, which is provisioned for one company by `scripts/provision-dedicated.mjs`, the same script operators use.
- Both databases are reached through Hyperdrive bindings as `stockroom_app`, exactly as in production.
- The branch is deleted at the end.

The cross-tenant suite has one **shared-tier company A** and one **dedicated company B** (`test/tenancy/cross-tenant.test.ts`). Every attack below must fail, and every one did.

| Attack (as A, against B, or the reverse) | Result |
| --- | --- |
| Read B's rows from the shared database, or anyone else's from B's database (owner view, RLS bypassed) | B has 0 rows in the shared database. B's database holds only B's rows in every business table, even before RLS. |
| Guess an order number that exists only in B (`get_order`) | "No order … in your company", word for word the same as for an order that doesn't exist |
| Read a guessed resource URI (`stockroom://orders/SO-1001`, `org:<B>:settings`) | JSON-RPC error. The server exposes no resources. |
| Pass `org_id`, `orgId` or `user_id` naming B as a tool argument | Ignored (dropped by the schema): A's own order and A's own list came back. No tool input schema has a company, user or tenant field. |
| Use a token naming a company the user isn't in | HTTP 403 before any tool runs |
| KV: change A's settings and look for it in B | A's key `org:<A>:settings` cleared and reloaded. B's key and values unchanged, cached or fresh. |
| Run a query with its `WHERE` removed | Shared database with A set: only A's rows. B's database with B set: only B's. B's database with A set (a misrouted company): 0 rows. No company set: 0 rows. |
| A dedicated company whose binding is missing | Tool error. The shared database is never used as a fallback. |
| A member calls each admin tool (`update_company_settings`, `invite_member`, `remove_member`, `list_company_members`) | `Forbidden (403)` from each one, and nothing changed |
| A demoted admin calls an admin tool with their old token | `Forbidden (403)` on the very next call |
| A removed member uses their still-valid token | HTTP 403 on the next request (`remove_member` in the dedicated company) |
| B's admin removes A's member by email | "No member with that email in your company", the same as for an unknown email. A's member keeps working. |
| Accept A's invitation as someone else, or with the right email before it's verified, or twice | Refused every time. Accepted only once the matching email is verified, and the new membership is in A only. |
| Accept B's invitation as a verified user of a different email | Refused |

The other suites still pass with the new tools and tables:
- `security.test.ts`: role rights, RLS forced on every business table now including `company_settings`, the TRUNCATE and view gaps, and the data matrix. B can't insert A's settings row, and an UPDATE aimed at it changes 0 rows.
- `query-check.test.ts`: every query function, now including `getOrder`, `readSettings` and `writeSettings`, gives the same answer as the Worker's role and as the owner with RLS bypassed.
- `test/tenancy/helpers.test.ts`: `tenantKey`, `tenantObjectName`, `TenantEnvelope`, the router's fail-closed rule, and the company picker's no-loop rule.

One finding along the way: with all eight test files running at once, the small test compute dropped connections mid-query ("Connection terminated unexpectedly"), so the tools reported a database error. The tests now run one file at a time (`fileParallelism: false`). In production, Hyperdrive pools connections near Neon, so this doesn't apply there.

### On the deployed server (4 December 2026)

There were two real users:
- Lahore Distributors (shared tier) in Claude
- Indus Industrial (enterprise tier, its own database) in ChatGPT

Each saw only its own orders, and asking for the other company's order number got the same "not found" answer as a missing order. Hyperdrive analytics per config showed each company's queries reaching its own database (15 queries shared, 20 enterprise). A user in both companies chose each in turn on the deployed server, and the picker didn't loop. As a member of Lahore, that user was refused `update_company_settings`. The details are in NOTES.md.

