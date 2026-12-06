# Step 12: Background Work with Queues

Live MCP URL: https://learn-mcp-step-12.alishbafatima25.workers.dev/mcp

## What this step adds

Bulk order imports that run in the background with Cloudflare Queues. The Worker that serves `/mcp` is the producer (a tool sends batches) and the consumer (its `queue()` handler writes them).

- **Queues** (`wrangler.jsonc`): `learn-mcp-step-12-order-imports`, bound as `ORDER_IMPORTS` for sending, with a consumer configured like this:
  - batches of up to 5 messages, or whatever arrives within 2 seconds;
  - 3 retries, with the delay the consumer asks for;
  - at most 2 consumer calls at once, so Neon isn't flooded;
  - dead-letter queue `learn-mcp-step-12-order-imports-dlq`, which has its own consumer.
  The step number is in each queue name: a queue has one consumer, so a later step that copied this config with the same names would take this step's messages.
- **Neon migration** `db/migrations/0013_order_imports.sql` (both tenant databases):
  - `imports`: one row per import, with who started it, row count, and status `running` / `done` / `refused` plus the reason;
  - `import_rows`: one outcome per CSV line (`done` with its order number, `failed` with a reason, or `refused`), keyed by `(org_id, import_id, line)`;
  - `orders.import_id` and `orders.import_line`, with a unique index on `(org_id, import_id, import_line)`;
  - row-level security forced on both new tables. `stockroom_app` may add imports and line outcomes, and may update only `imports` (to mark one done or refused).

| Tool | What it does | Annotations |
| --- | --- | --- |
| `bulk_import_orders` | **Company admins only**; checks the write rate limit first. Takes CSV text with the header `customer_email,order_date,product,quantity` (any column order) and one order per row. Checks the header and size (at most 1,000 rows and 100,000 characters), records the import in Neon, puts the rows on the queue in batches of 50, each message wrapped in the tenant envelope, and answers at once with the import ID. | not read-only, not destructive, not idempotent (each call is a new import) |
| `get_import_status` | Shows one of **your own** imports in this company (the latest if no ID is given): rows done, failed, refused and waiting, whether it is finished, and why it was refused. Lists up to 20 failed lines with their reasons and groups the rest by reason. Reasons quoting the file are shown as quoted data. | read-only |

**The consumer** (`src/imports.ts`) handles each message like this:

1. It reads the message as untrusted input: Zod checks the message, and `parseEnvelope` checks the tenant envelope.
2. **Authority at run time.** It re-checks in D1, right before writing, that the user in the envelope is still a member of that company **and still an admin**. If not, it marks the import `refused` with a clear reason, marks the batch's lines refused, acks the message and writes no order. Every later batch of that import is refused too, even if the user is added back.
3. It checks that the import belongs to that company and was started by that user. If not, it writes nothing.
4. It writes the batch in one transaction through the step 7 tenant router (`withTenantDb`, so row-level security applies), under the company's advisory lock.
   - Each line is checked with Zod: email, a real date, a product name, and a whole quantity from 1 to 10,000.
   - Each valid line goes to the same `createOrder` as `create_order`, with catalog prices, inside its own savepoint, so a line the catalog rejects fails alone.
   - Every line's outcome is recorded with a reason.

**Idempotent.** Delivery is at least once, so a line that already has an outcome in `import_rows` is skipped. Its outcome is written in the same transaction as its order. The unique index on `orders` is a second guard: one line can never make two orders.

**Which errors retry and which don't:**
- A malformed message, a forged envelope or an unknown import is acked and logged; retrying can't fix it.
- A refusal, and lines that fail their checks, are recorded and acked.
- Anything else retries the whole message: Neon or Hyperdrive down, a timeout, a missing database binding. The delay grows: 10 s, 20 s, 30 s.

**The dead-letter queue** has a consumer. It marks each dead message's lines failed ("ran out of retries, import these lines again"), so every import finishes instead of waiting forever. A dead-letter queue with no consumer would keep its messages 4 days, then delete them.

## Tenant isolation

- **The company comes from the token, never the file.** Every message carries the step 7 envelope (`orgId`, `userId`, `requestId`) from `tenantEnvelope(tenant)`. The CSV has no company column, and tool arguments such as `org_id` or `user_id` are dropped by the schema.
- **The consumer re-checks before writing.** Membership and role come from D1 at the moment of the write, not from when the import started. Orders go through the tenant router into the envelope's company only, so B's rows land in B's dedicated database and never in the shared one.
- **An import can't write into another company.**
  - A message whose envelope names another company, or another user, finds no such import there and writes nothing.
  - A CSV row naming another company's customer fails exactly like a missing customer.
  - `get_import_status` shows only imports the caller started, in the caller's company.
- **Tests:**
  - `test/imports.test.ts`:
    - CSV checks: header in any order, quoted values, line numbers, size and row limits, members refused;
    - a 55-row import in 2 messages, delivered out of order: 8 orders, 47 failed lines with exact reasons, and a summary;
    - duplicate delivery, including two deliveries of the same batch at the same moment: still 8 orders;
    - **a user removed mid-import**: batches 2 and 3 are refused and acked, with no orders written, even after the user is re-added;
    - **an admin demoted mid-import**: the next batch is refused with the reason;
    - a database failure retries the message (20 s on attempt 2), then the dead-letter consumer finishes the import as failed, and a late copy makes no order;
    - malformed and forged messages are acked with nothing written.
  - `test/tenancy/cross-tenant.test.ts`, new "bulk imports stay inside their company" block:
    - B's file naming A's customer fails inside B and reaches nothing of A's;
    - each company's import writes only into its own database;
    - forged envelopes (B's import with A's company, or with A's user) write nothing;
    - A can't read B's import status.
  - The data matrix, the write attempts, `TRUNCATE` and the row-level-security checks now cover `imports` and `import_rows`, and the query check covers `importStatus`.
  - `test/sales.test.ts` now counts **twenty-six tools, ten of them write tools**. The rate-limit test also refuses `bulk_import_orders`.

## Run, test, deploy

```bash
npm ci
cp .dev.vars.example .dev.vars    # then set BETTER_AUTH_SECRET
cp .env.example .env              # NEON_PROJECT_ID and the local Hyperdrive strings (stockroom_app on step-12)
npm run typecheck
npm test                          # temporary Neon branch, all tests, branch deleted (about 10 minutes; don't stop it midway)
npm run dev
```

New migration on this step's Neon branch (done):

```bash
# step-12, both tenant databases, owner URLs set for this one run only (never written to disk):
DATABASE_OWNER_URL="$(npx neon connection-string step-12 --project-id <id> --database-name neondb --role-name neondb_owner)" \
DATABASE_OWNER_URL_ENTERPRISE="$(npx neon connection-string step-12 --project-id <id> --database-name tenant_enterprise --role-name neondb_owner)" \
node scripts/migrate-all.mjs
```

Deploy: `npm run deploy` (done 5 December 2026; `/` returns 200 and `/mcp` without a token returns 401). The deploy lists the producer and both consumers.

Tests: `npm run typecheck` clean; `npm test` 139 tests in 10 files. The full run passed 138; the one failure was the retry test expecting the runner to report the retry delay, which it doesn't. The test now checks the 20-second delay with a spy, and a rerun of `test/imports.test.ts` passed 8 of 8. Resources of this step only:
- D1 `learn-mcp-step-12-auth`
- KV `learn-mcp-step-12-cache`
- Neon branch `step-12` (from `step-11`)
- Hyperdrive `learn-mcp-step-12` and `learn-mcp-step-12-enterprise`
- Queues `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`
- CI: `.github/workflows/step-12-ci.yml`

## Where to see the queues in the Cloudflare dashboard

- **Storage & databases → Queues → `learn-mcp-step-12-order-imports`:** messages waiting, the producer and consumer (the Worker `learn-mcp-step-12`), its settings (batch size, retries, dead-letter queue), and **Metrics** for messages sent, delivered, retried and failed.
- **The same page for `learn-mcp-step-12-order-imports-dlq`:** messages that ran out of retries. It should stay near zero, because its consumer finishes them.
- **Workers & Pages → `learn-mcp-step-12` → Observability / Logs:** the consumer's runs. Each log line carries the company, request ID and import ID, never row contents.

## Queue or Workflow?

A Queue fits this job because an import is many independent pieces (each batch, each line) that can run in any order, be retried on their own, and be spread out so Neon isn't flooded. A Workflow (step 13) fits one job with ordered steps, waits and a status of its own, such as "import, then email a summary, then wait for approval".

## When clients support file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context; that is why the 1,000-row and 100,000-character limits stay. With MCP's File Uploads extension (an experimental draft), `bulk_import_orders` would change like this:
1. It returns an upload target: a pre-signed URL for a Cloudflare R2 object under a company-scoped key, `org:<orgId>:imports:<importId>.csv`.
2. The client sends the file there directly, so the bytes never pass through the model.
3. A second call (or an R2 event notification) checks the header and queues batches that point to the file's line ranges.
4. The consumer reads its lines from R2. The tenant envelope and the re-check stay the same, and the limits can grow.

## Live test

Typed by me in each client, connected to the live URL above (screenshots `claude.png`, `chatgpt.png`):

| Client | Prompt | What showed |
| --- | --- | --- |
| Claude | "Bulk import these orders:" plus a 5-row CSV (4 good rows, 1 with Golden Caviar 1kg, which isn't in the catalog) | `bulk_import_orders`, then `get_import_status`: 4 imported at catalog list price, 1 failed ("That product isn't in your catalog"). Claude searched for a near match, found none, and said to retry only that line: importing the whole list again would add the four orders twice. |
| Claude | "Check the status of my import until it's finished." | "That import has already finished": 4 imported, 1 failed, none waiting. |
| Claude | "Make a CSV of 120 past orders for November 2026 … then bulk import it and show me the status until it's done." | Claude made the CSV (a file in the chat), imported it and kept polling: 50 → 100 → 120 of 120, none failed or refused. Import `2004390c…` in Neon: done, 120 rows handled, 120 orders. |
| ChatGPT | The same 5-row CSV | ChatGPT showed the rows in a table, warned that importing the same CSV twice makes duplicates, and asked before importing. |
| ChatGPT | "Check the status of my import until it's finished." | A "Bulk import completed" card: 4 imported, 1 failed, 0 refused, 0 waiting, and the failed line 6 (Golden Caviar 1kg, "Unknown product"). It showed my latest import, `138da7af…`, the one Claude started: imports belong to me in my company, not to one app. |
| ChatGPT | The same 120-order prompt | ChatGPT made the CSV and started import `dbb4e29a…` ("Still processing, 0 / 120", 3 batches), then stopped polling. It said it wouldn't claim the orders were imported, and that no second import had been sent. Neon later showed it done: 120 rows handled, 120 orders, about 6 minutes after it started, because it ran right after Claude's 120-row import on the same queue. |

## Skipped or done by hand

- **No `step-12-dev` branch.** Neon's free plan allows 10 branches. Before this step the project had 9, and `npm test` needs one free slot for its temporary branch.
  - I deleted `step-11-dev` (step 11's local-dev branch; step 11's live Worker uses `step-11` and still works), which was the only branch that could be deleted, because Neon won't delete a branch with children.
  - I skipped `step-12-dev`, so the project now has 9 branches.
  - The local `.env` (git-ignored) points `npm run dev` at `step-12` as `stockroom_app` (no `BYPASSRLS`), and holds no owner URL. Migrations get the owner URLs for one run only.
- Done outside the code: migration 0013 on `step-12`, both tenant databases.
- Creating the queues with Wrangler failed a few times with Cloudflare API error 10013; it worked on retry.
- After deploying, click **Refresh tools** for the step 12 app in ChatGPT's plugin settings, then start a new chat with the app chip, because ChatGPT keeps its own copy of the tool list.

## Project defence

- Not a milestone step (milestones are steps 4, 8, 10, 15, 18 and 21).

## Reflection

- **What I learned:** A queue lets a tool answer at once and do the slow work in the background, in small batches. Because a message can arrive twice, every write must be safe to repeat: here the key on import line means one line makes one order, however often its batch is delivered. Each message carries the company and user, and the consumer checks them again before it writes, because the person may have lost the right to import since the tool call.
- **What was hard, and how I got past it:** Knowing when an import was really done. Claude kept checking until 120 of 120, but ChatGPT stopped at 0 of 120 while my second import waited behind Claude's on the same queue. I checked the `imports` table in Neon and saw it finished with 120 orders. That is why `get_import_status` exists: the model can always ask again instead of guessing.
- **What I will learn next on my own:** How to tune a queue's batch size, concurrency and retries for a bigger import, and how the File Uploads extension would let a CSV skip the model's context.
