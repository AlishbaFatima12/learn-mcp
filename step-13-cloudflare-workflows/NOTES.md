# Step 13: Durable Jobs with Cloudflare Workflows

Live MCP URL: https://learn-mcp-step-13.alishbafatima25.workers.dev/mcp

## What this step adds

Year-end sales reports built by a Cloudflare Workflow, defined and bound in the same Worker that serves `/mcp`. A report reads a year of orders, computes the summaries, saves them in Neon, then waits for a company admin's approval before it is published.

- **Workflow** (`wrangler.jsonc`): `learn-mcp-step-13-sales-report`, class `SalesReportWorkflow` (`src/reports.ts`, exported from `src/index.ts`), bound as `SALES_REPORT`. Each run's instance ID is its report ID.
- **Its steps**, each a named `step.do` whose result is saved, so a crash or redeploy resumes the run instead of restarting it:
  1. `check the starter`: the starter is still a member, and the run belongs to a report they started in that company.
  2. `read orders page 1`, `read orders page 2`, …: the year's orders, 500 per page (keyset on `order_id`), each page totalled by month, product and customer in whole cents. A page already read is never read again.
  3. `compute the summaries`: adds the pages up (pure arithmetic): totals, revenue by month, top 10 products, top 10 customers.
  4. `save the report`: into `sales_reports`, status `awaiting_approval`.
  5. `wait for approval`: `step.waitForEvent` for the `report-approval` event, up to 7 days. While it waits, the instance is paused and uses no CPU. If nobody approves in time, the report is marked `expired`.
  6. `check authority and publish`: re-checks in D1 that the approver is **still an admin** and the starter **still a member**, then publishes. If either lost the right, the report ends `refused` with the reason.
  - Steps that touch Neon retry 3 times (5 s, then exponential backoff, 2-minute timeout). If a step runs out of retries, a `record the failure` step marks the report `failed` with the step's name and what to do next, and the run ends as errored.
- **Neon migration** `db/migrations/0014_sales_reports.sql` (both tenant databases): one row per report with the starter, year, status (`running` / `awaiting_approval` / `published` / `refused` / `expired` / `failed`), current step, pages read, the finished report (`jsonb`), approver and reason. Row-level security is forced; `stockroom_app` may select, insert and update, but never delete or truncate.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `start_sales_report` | Any member; checks the write rate limit first. Takes `year`, records the report in Neon, creates the Workflow instance with the tenant envelope as its params, and answers at once with the report ID. | not read-only, not destructive, not idempotent (each call is a new run) |
| `get_report_status` | A report of **your company** by ID (or your latest). Shows the status, current step, pages read, the reason for a refusal or failure, and, once computed, the summary (never the raw pages). Adds the Workflow's own run state. | read-only |
| `approve_report` | **Company admins only**; rate-limited. Only for a report of your company that is awaiting approval. Sends the approval event (approver ID and request ID) to that run. | not read-only, not destructive, idempotent (a second approval changes nothing) |

**Why each step is safe to retry (idempotent):**
- Reading a page is a read. Its progress update uses `greatest(pages_read, n)`.
- Computing is pure: the same saved pages always give the same report.
- Every write is keyed by `(org_id, report_id)` and moves the report on only from the status it expects (for example, publish only `WHERE status = 'awaiting_approval'`), so running the step again changes nothing. A second publish returns the same answer and keeps the first `published_at`.

## Tenant isolation

- **The company comes from the token, never the model.** The run's params are the step 7 envelope (`orgId`, `userId`, `requestId`) from `tenantEnvelope(tenant)`, plus the report ID and the year. No tool takes a company or user ID; extra arguments are dropped by the schema.
- **Re-checked before every step that touches data.** The starter's membership is read from D1 at that moment, not when the run started. Queries go through the step 7 tenant router (`withTenantDb`, row-level security on), so a dedicated company's report is read from and written to its own database only.
- **Authority at run time.** Right before publishing, the approver must still be an admin and the starter still a member. If not, the report is `refused` with a clear reason and is not published.
- **Status and approval are company-scoped.** `get_report_status` and `approve_report` look the report up in the caller's company (RLS plus an `org_id` filter). Another company's report ID gets the same "No report … in your company" as an ID that doesn't exist.
- **Tests:**
  - `test/reports.test.ts`:
    - the full path: a member starts, the run waits, a member can't approve, an admin approves, it is published, and approving again changes nothing;
    - a page read that fails twice is retried, and the report is the same;
    - a step that keeps failing ends the run `failed`, naming the step, without the raw error;
    - nobody approves in time: `expired`;
    - **an approver demoted between approving and publishing: refused, not published**;
    - an approval that arrives after the demotion: refused;
    - **a starter removed before the first step: stops at once, reads nothing**;
    - the publish step with a removed starter: refused; the publish step run twice: published once;
    - the report's numbers are exact, and page totals add up in whole cents.
  - `test/tenancy/cross-tenant.test.ts`, new "sales report runs stay inside their company" block:
    - B's run lives only in B's dedicated database and counts only B's orders;
    - A can't see or approve B's run;
    - forged params (B's report with A's company, or with A's user, or no envelope) read and write nothing.
  - The data matrix, the write attempts, the grants and the row-level-security checks now cover `sales_reports`, and the query check covers `readOrdersPage` and `reportStatus`.
  - `test/sales.test.ts` now counts **twenty-nine tools, twelve of them write tools**. The rate-limit test also refuses `start_sales_report` and `approve_report`.

## Run, test, deploy

```bash
npm ci
cp .dev.vars.example .dev.vars    # then set BETTER_AUTH_SECRET
cp .env.example .env              # NEON_PROJECT_ID, APP_DB_PASSWORD and the local Hyperdrive strings (stockroom_app on step-13)
npm run typecheck
npm test                          # throwaway test_* databases on step-13, all tests, databases dropped (about 10 minutes; don't stop it midway)
npm run dev
```

New migration on this step's Neon branch (done):

```bash
# step-13, both tenant databases, owner URLs set for this one run only (never written to disk):
DATABASE_OWNER_URL="$(npx neon connection-string step-13 --project-id <id> --database-name neondb --role-name neondb_owner)" \
DATABASE_OWNER_URL_ENTERPRISE="$(npx neon connection-string step-13 --project-id <id> --database-name tenant_enterprise --role-name neondb_owner)" \
node scripts/migrate-all.mjs
```

Deploy: `npm run deploy` (done 6 December 2026, version `c67797b1`; `/` returns 200 and `/mcp` without a token returns 401). The deploy lists the Workflow `learn-mcp-step-13-sales-report`, the queue producer and both consumers. `BETTER_AUTH_SECRET` set with `wrangler secret put`.

Tests: `npm run typecheck` clean; `npm test` 152 tests in 11 files, all passed in one run (throwaway databases `test_20261206075906` and `test_dedicated_20261206075906` on `step-13`, both dropped afterwards).

Resources of this step only:
- D1 `learn-mcp-step-13-auth`
- KV `learn-mcp-step-13-cache`
- Neon branch `step-13` (from `step-12`)
- Hyperdrive `learn-mcp-step-13` and `learn-mcp-step-13-enterprise`
- Queues `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq`
- Workflow `learn-mcp-step-13-sales-report`
- CI: `.github/workflows/step-13-ci.yml`

## Where to see the runs in the Cloudflare dashboard

- **Workers & Pages → Workflows → `learn-mcp-step-13-sales-report`:** every run (instance) by report ID, with its status (running, waiting, complete, errored). Open one to see each step: its result, how long it took, and any retries with their errors. A run waiting for approval shows `wait for approval` as waiting.
- **Workers & Pages → `learn-mcp-step-13` → Observability / Logs:** the Worker's logs, including "sales report refused" and "sales report failed" lines with the company, request ID and report ID, never report contents.
- **Testing a retry by hand:** suspend the step-13 compute in Neon (or give Hyperdrive a wrong password) while a report reads its pages. The step's retries show in the run's step list. When Neon is back, the step succeeds and the run carries on, without starting again.

## Workflow, Queue or Durable Object?

A Workflow fits a report because it is one job with ordered steps, a long wait for a person, and a status the model can check. Step 12's Queue fits many independent pieces (import batches) that can run in any order. Step 11's Durable Object fits small per-user state (a draft, a rate limit) that must always be consistent.

## Live test

Typed by me in each client, connected to the live URL above (screenshots `claude.png`, `chatgpt.png`):

| Client | Prompt | What showed |
| --- | --- | --- |
| Claude | "Start my company's year-end sales report for 2026." | `start_sales_report`, then `get_report_status`: report `a0ee6c8f…` for Lahore Distributors computed and **awaiting approval**: 389 orders, 3,546 units, revenue 5,272,700 before tax. Claude flagged November (2,445,120, about 46% of the year) and the part-month December before approving, and didn't approve on its own: "approving publishes it". |
| Claude | "Check the status of my sales report until it's awaiting approval, then show me the totals, revenue by month, top products and top customers." | Still awaiting approval. A revenue-by-month chart, the month table, the top 5 products (Basmati Rice 5kg 1,785,200 first) and top 5 customers (Karachi Foods 1,517,630 first). |
| Claude | "Looks right — approve the report, then show me its status." | `approve_report`, then status **Published** for `a0ee6c8f…`: "Before publishing, the system confirmed you're still an admin." |
| ChatGPT | "Start my company's year-end sales report for 2026." | Report `2e87c905…`, "Awaiting admin approval", with the same figures, a monthly chart and the steps still to come (approval pending, not yet published). ChatGPT said it had not approved it for me. |
| ChatGPT | "Check the status of my sales report until it's awaiting approval, then show me …" | Awaiting approval, 1 page of orders read. Totals, revenue by month with a chart, the top products and top customers with units and orders. |
| ChatGPT | "Looks right — approve the report, then show me its status." | "Your 2026 sales report has been approved and published", and the status table says Published, with "The server confirms: 'The report is published.'" |

## Skipped or done by hand

- **npm test uses throwaway databases, not a temporary branch.** Neon's free plan allows 10 branches. With `step-13` the project has all 10, and they form one chain (`main` → `step-05` → … → `step-12` → `step-13`). Neon won't delete a branch that has children, so no branch could be deleted to make room.
  - `scripts/test-with-branch.mjs` now creates `test_<time>` and `test_dedicated_<time>` on `step-13`, migrates them fresh, and drops them in a `finally` block. It only ever drops `test_*` databases it created, never `neondb` or `tenant_enterprise`.
  - It connects as `stockroom_app` with the branch's existing password (`APP_DB_PASSWORD`) and never changes it, because a role belongs to the whole branch and the live Hyperdrive configs use it.
  - An interrupted run leaves at most `test_*` databases, which are safe to drop by hand.
- **No `step-13-dev` branch**, for the same reason. The local `.env` (git-ignored) points `npm run dev` at `step-13` as `stockroom_app` (no `BYPASSRLS`) and holds no owner URL. Migrations get the owner URLs for one run only.
- Done outside the code: the sign-in accounts (user, account, organization, member and tenant tables) copied from step 12's auth D1 into `learn-mcp-step-13-auth`; at first they were missing, and sign-in failed.
- Done outside the code: migration 0014 on `step-13`, both tenant databases.
- After deploying, click **Refresh tools** for the step 13 app in ChatGPT's plugin settings, then start a new chat with the app chip, because ChatGPT keeps its own copy of the tool list.
- To test approval live, the signed-in user must be an admin of their company (the first user of a company is). To see a report with numbers, the company needs orders in the chosen year (seed with `npm run db:seed -- --org <id>`, owner URL for that run only, or create a few orders first).

## Project defence

- Not a milestone step (milestones are steps 4, 8, 10, 15, 18 and 21).

## Own databases (10 December 2026)

Until 10 December 2026, steps 13 to 18 all read the same two Neon databases, `neondb` and `tenant_enterprise` on branch `step-13` (the free plan's 10 branches were used up). Now this step has its own, `step13` and `step13_enterprise`, on the same branch:

- **Copied** with step 19's `scripts/copy-database.mjs`: it migrates the new database, then copies every table in foreign-key order and moves the sequences on. Afterwards every table's row count was compared with the source, and all matched.
- **Re-pointed** this step's two Hyperdrive configs (`learn-mcp-step-13`, `learn-mcp-step-13-enterprise`) at them with `wrangler hyperdrive update <id> --database step13`. No code changed: the Hyperdrive IDs in `wrangler.jsonc` are the same, and only the database they reach changed, so the code at the `step-13-done` tag is what runs.
- **Checked live:** `/` returns 200 and `/mcp` without a token returns 401; a new test user signed in through OAuth, and `list_orders` answered. Neon's `pg_stat_activity` showed the app role (`stockroom_app`) connected to `step13`, and no step connected to `neondb` any more.
- `neondb` and `tenant_enterprise` are kept, unused, as a backup.

So a migration or a test write in one step can no longer change another step's data.

**After grading (14 December 2026, tag `step-13-done-v2`).** The Board graded this step at `step-13-done` (6 December), which was tagged before this change, so it still showed the shared `neondb`. The change was live, but `wrangler.jsonc`'s comments and `.env.example` still named `neondb` and `tenant_enterprise`. I corrected `wrangler.jsonc`'s comments and `.env.example`; no code, Hyperdrive ID or data changed. Checked again the same day:

- `wrangler hyperdrive list`: `learn-mcp-step-13` reaches `step13` and `learn-mcp-step-13-enterprise` reaches `step13_enterprise`, the IDs in `wrangler.jsonc`.
- In both databases (read-only queries as the owner): the copied data (859 orders across 4 companies in `step13`, 8 in `step13_enterprise`), all 14 migrations, row-level security forced on all 12 tables, and `stockroom_app` allowed to connect.
- Live: `/` returns 200 and `/mcp` without a token returns 401.

## Reflection

- **What I learned:** I learned admin approval with Workflows.
- **What was hard, and how I got past it:** Sign-in failed because the new step had no accounts, and the Neon free plan ran out of branches, but I solved it successfully, step by step.
- **What I will learn next on my own:** I will learn about long-running work.
