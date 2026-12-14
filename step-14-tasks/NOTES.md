# Step 14: Long-Running Work with Tasks

Live MCP URL: https://learn-mcp-step-14.alishbafatima25.workers.dev/mcp

## What this step adds

The step 13 sales report Workflow, now behind the standard MCP Tasks extension (`io.modelcontextprotocol/tasks`). A client that supports Tasks starts a report and gets a task handle at once. It then follows the task with `tasks/get`, answers its questions with `tasks/update` and stops it with `tasks/cancel`, with no custom status tools needed. The work itself still runs on the step 13 Workflow.

- **The extension is declared** in `server/discover` (`capabilities.extensions["io.modelcontextprotocol/tasks"]: {}`), from `src/server.ts`.
- **Task handle = Workflow instance ID = report ID.** `generate_sales_report` creates the report row and the Workflow run, then returns a `CreateTaskResult` (`resultType: "task"`, `taskId`, `status`, `statusMessage`, `createdAt`, `lastUpdatedAt`, `ttlMs: null`, `pollIntervalMs: 3000`). The run exists before the answer, so `tasks/get` resolves at once.
- **Stateless.** Nothing about a task lives in the Worker's memory. `tasks/get` derives the task from the report row in Neon (row-level security, filtered by the caller's company) and the Workflow instance's own status (`src/tasks.ts`), so any copy of the Worker can answer for any task.
- **Status mapping** (`describeTask` in `src/tasks.ts`):

| Report row / Workflow run | Task status |
| --- | --- |
| running, step "waiting for confirmation (N months, M orders)" | `input_required`, with an `elicitation/create` form in `inputRequests.confirm_report_size` |
| running | `working`; `statusMessage` is the real step, for example "reading orders (page 3); 3 page(s) of orders read" |
| report computed (awaiting approval, published, or refused or expired later) | `completed`; `result` is the report as a tool result (text plus `structuredContent`) |
| refused or expired before computing, or the run was terminated | `cancelled`; `statusMessage` is the reason |
| failed, or the run errored | `failed`; `error` is `-32603` with the reason, never the raw error |

- **Progress** comes from the Workflow's own steps (the current step and pages read), not from a timer. No `notifications/progress`, because the extension doesn't allow them on tasks.
- **`input_required` (new in the Workflow).** `generate_sales_report` takes `year` and `months` (1 to 24 months from 1 January, default 12). A report longer than 12 months first runs a step called `ask for confirmation`. It counts the orders in the period and sets the step to "waiting for confirmation". The run then waits with `step.waitForEvent("wait for confirmation", { type: "report-confirmation", timeout: "1 day" })`. The task shows `input_required` with a form that states the size ("18 months from January 2026, about 2 orders … Build it?"). The client answers with `tasks/update`, the server sends the answer to the run as an event, and the step `check the confirmation` then:
  - refuses an answer from anyone but the starter;
  - re-checks in D1 that the starter is **still a member**; if not, the task is cancelled with "removed from the company while it waited";
  - cancels the task if the starter declined;
  - otherwise carries on reading orders.
  - If nobody answers within a day, the task is cancelled.
- **Cancellation.** `tasks/cancel` (the starter or a company admin) calls `terminate()` on the Workflow instance, so no later step can publish anything. The report row is marked `refused` ("Cancelled before it finished…"). Cancelling a finished task is refused.
- **Fallback for clients without Tasks.** The server never returns a task to a client that didn't declare the extension on that request. Such a client gets a plain answer with the report ID from `generate_sales_report` and follows it with `get_report_status`. A report longer than a year uses the plain two-call confirmation: the first call states the size and starts nothing, and the second call passes `confirmed: true`. `start_sales_report`, `get_report_status` and `approve_report` from step 13 are unchanged. `tasks/*` from a client without the extension answers `-32021`.
- **TaskStatus widget** (`widgets/task-status.tsx`, `ui://stockroom/task-status.html`), linked to `generate_sales_report` and `get_report_status`. It shows the status, the current step and pages read, and polls `get_report_status` every 3 s through the host until the report is computed. Then it shows the totals and a revenue-by-month bar chart. It uses only the standard MCP Apps API.
- No new Neon migration: the period and the confirmation flag travel in the run's params, and the waiting state is the existing `current_step` column.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `generate_sales_report` (new) | Any member; rate-limited. `year`, `months` (1 to 24, default 12), `confirmed` (only for apps without Tasks). Returns a task handle to Tasks clients, or a plain answer with the report ID to others. | not read-only, not destructive, not idempotent |
| `get_report_status` | As in step 13, now with the TaskStatus widget. | read-only |
| `start_sales_report`, `approve_report` | Unchanged from step 13 (the fallback, and the admin approval that publishes). | as step 13 |

## Tenant isolation

- **Ownership on every task request.** `tasks/get`, `tasks/update` and `tasks/cancel` look the task up in the caller's company only (the step 7 tenant router, RLS plus an `org_id` filter). Another company's task ID, a random ID and a malformed one all get the same `-32602 "Failed to retrieve task: Task not found"`, so a guessed ID reveals nothing.
- **Only the starter answers.** `tasks/update` from another member of the same company is refused. The run checks the answer's user against the envelope again.
- **Authority at run time.** A removed user can't call `tasks/update` (index.ts refuses the request with 403 before any handler runs). An answer that still reaches the run is re-checked against D1, and the task is cancelled with a clear reason instead of continuing.
- **Tests** (`test/tasks.test.ts`, new):
  - `server/discover` advertises the extension;
  - without Tasks: a plain answer, `tasks/get` answers `-32021`, and a report longer than a year asks first and starts nothing;
  - the task handle is the Workflow instance, and `tasks/get` ends `completed` with the report as its result;
  - an errored run is a `failed` task, without the raw error;
  - `input_required`: the form states the size, another member can't answer, unknown keys are ignored, and accepting carries the run on to an 18-month report;
  - a decline cancels the task and reads nothing, and a timeout cancels it;
  - **the starter removed while the task waits: their `tasks/update` gets 403, and an answer that arrives anyway cancels the task (refused, 0 pages read)**;
  - **`tasks/cancel` terminates the Workflow run** (instance status `terminated`), the task reads `cancelled`, and a second cancel is refused;
  - **tenant isolation: another company's task ID gets the same "not found" as a missing one from `tasks/get`, `tasks/update` and `tasks/cancel`**, and the other company's task is untouched.
  - `test/sales.test.ts` now counts **thirty tools, thirteen of them write tools**, and the TaskStatus widget.

## Client support for Tasks

From the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) and the step note (Anthropic, 24 November 2026: Tasks is generally available in Claude and Claude Code for Pro, Max and Ultra, and still rolling out to Team and Enterprise):

| Client | Tasks support (as checked on: 6 December 2026) | What the server does there |
| --- | --- | --- |
| Claude (claude.ai / Desktop) | Generally available for Pro, Max and Ultra (Anthropic, 24 November 2026). In my test, `generate_sales_report` showed the TaskStatus widget with the run working; Claude then also called `get_report_status` to read the figures, so from the chat alone I can't tell whether it followed the task with `tasks/get` or took the plain answer. | Returns a task handle when the request declares the extension, otherwise the plain answer with the report ID. |
| ChatGPT | Not seen working: the run was followed through the fallback tools, and the "Check a sales report" widget card showed "timed out" on each turn, while the text answers had the right figures. | Plain answer with the report ID from `generate_sales_report`, then `get_report_status` and `approve_report` (the step 13 tools). |

## Run, test, deploy

```bash
npm ci
cp .dev.vars.example .dev.vars    # then set BETTER_AUTH_SECRET
cp .env.example .env              # NEON_PROJECT_ID, APP_DB_PASSWORD and the local Hyperdrive strings (stockroom_app on step-13)
npm run typecheck
npm test                          # throwaway test_* databases on step-13, all tests, databases dropped (about 10 minutes; don't stop it midway)
npm run dev
```

Deploy: `npm run deploy` (done 6 December 2026, version `93b9fc26`; `/` returns 200, `/mcp` without a token returns 401, `/login` 200, and sign-in answers from the copied accounts). The deploy lists the Workflow `learn-mcp-step-14-sales-report`, the queue producer and both consumers. `BETTER_AUTH_SECRET` set with `wrangler secret put`.

Tests: `npm run typecheck` clean; `npm test`, one full run: 162 tests in 12 files, 157 passed and 5 failed (throwaway databases `test_20261206083814` and `test_dedicated_20261206083814` on `step-13`, both dropped). The failures were in two files:
- `test/tasks.test.ts` (4): the SDK lifts `inputResponses` out of `tasks/update` params into `ctx.mcpReq.inputResponses`, so the handler's required `inputResponses` field failed. The handler now reads it from there. The `-32021` test also expected the wrong shape: the error comes back with HTTP 400.
- `test/query-check.test.ts` (1): the list of exported report functions didn't include the new ones. `countOrders` and the 18-month `readOrdersPage` now have a both-ways check too.

After the fix, those two files were rerun on their own: 19 tests, all passed (`test_20261206090032` and `test_dedicated_20261206090032`, both dropped). The server was redeployed with the fix (version `93b9fc26`).

Resources of this step only:
- D1 `learn-mcp-step-14-auth` (auth migrations, plus the sign-in accounts copied from step 13)
- KV `learn-mcp-step-14-cache`
- Hyperdrive `learn-mcp-step-14` and `learn-mcp-step-14-enterprise` (query caching off), on Neon branch `step-13`
- Queues `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`
- Workflow `learn-mcp-step-14-sales-report`
- CI: `.github/workflows/step-14-ci.yml`

## Live test

Typed by me in each client, connected to the live URL above (screenshots `claude.png`, `chatgpt.png`):

| Client | Prompt | What showed |
| --- | --- | --- |
| Claude | Generate my company's 2026 year-end sales report as a background task and show me its progress. | `generate_sales_report` started report `c5f2f5fd-8b3a-4425-974e-46c694eff563`; its TaskStatus card showed "Sales report 2026, running" with a progress bar. Two `get_report_status` cards followed, the second "awaiting approval, 1 page read": 389 orders, 3,546 units, revenue 5,272,700, with a bar per month. Claude pointed out that November (2,445,120) is almost half the year and that December is only partly counted. |
| Claude | Check the task until the report is waiting for approval, then show me the totals, top products and top customers. | Status card "awaiting approval", then the totals, the top 5 products (Basmati Rice 5kg 1,785,200 first) and the top 5 customers (Karachi Foods 1,517,630 first). |
| Claude | Looks right — approve the report, then show me the final status. | Approved; the status card read "published", with the same figures. Claude noted that December only counts up to 6 December. |
| ChatGPT | Generate my company's 2026 year-end sales report as a background task and show me its progress. | "Background report started" for report `20045f4e-cad4-4dfe-b145-ae16368dd94c` (status running, approval required). ChatGPT checked it until "Awaiting approval" and showed the totals (389 orders, 3,546 units, 5,272,700), a revenue-by-month chart, the top 5 products and customers, and "I haven't approved or published the report". The widget card showed "Check a sales report timed out". |
| ChatGPT | Check the task until the report is waiting for approval, then show me the totals, top products and top customers. | "Awaiting approval": the same totals, the top 10 products and the top 10 customers, and a task status table (generation complete, 1 page read, approval pending, not published). |
| ChatGPT | Looks right — approve the report, then show me the final status. | "Successfully published": the final status card (Published, 5,272,700, 389 orders, 3,546 units, approved by you, published 6 December 2026) and "Workflow completed successfully". |

Both clients got the same totals from the same data (step 14 shares step 13's Neon branch), and in both the report waited for approval and only published after I approved it.

## Skipped or done by hand

- **No Neon branch `step-14`.** The project has all 10 of the free plan's branches, in one chain (`main` → `step-05` → … → `step-13`), and Neon won't delete a branch that has children. Step 14 adds no migration, so its own Hyperdrive configs point at branch `step-13` (`neondb` and `tenant_enterprise`), connecting as `stockroom_app` with that branch's existing password. `npm test` keeps step 13's throwaway `test_*` databases on `step-13` (`scripts/test-with-branch.mjs`, `TEST_BRANCH = "step-13"`). So step 14 shares step 13's data, and any later step that needs a migration must solve the branch limit first.
- Done outside the code: the sign-in accounts (user, account, organization, member and tenant tables) copied from `learn-mcp-step-13-auth` into `learn-mcp-step-14-auth` with `wrangler d1 export --no-schema` and `d1 execute`; the dump file was deleted afterwards.
- After deploying, click **Refresh tools** for the step 14 app in ChatGPT's plugin settings, then start a new chat with the app chip, because ChatGPT keeps its own copy of the tool list.
- The company needs orders in the chosen period to show numbers (seed with `npm run db:seed -- --org <id>`, owner URL for that run only).

## Project defence

- Not a milestone step (milestones are steps 4, 8, 10, 15, 18 and 21).

## Own databases (10 December 2026)

Until 10 December 2026, steps 13 to 18 all read the same two Neon databases, `neondb` and `tenant_enterprise` on branch `step-13` (the free plan's 10 branches were used up). Now this step has its own, `step14` and `step14_enterprise`, on the same branch:

- **Copied** with step 19's `scripts/copy-database.mjs`: it migrates the new database, then copies every table in foreign-key order and moves the sequences on. Afterwards every table's row count was compared with the source, and all matched.
- **Re-pointed** this step's two Hyperdrive configs (`learn-mcp-step-14`, `learn-mcp-step-14-enterprise`) at them with `wrangler hyperdrive update <id> --database step14`. No code changed: the Hyperdrive IDs in `wrangler.jsonc` are the same, and only the database they reach changed, so the code at the `step-14-done` tag is what runs.
- **Checked live:** `/` returns 200 and `/mcp` without a token returns 401; a new test user signed in through OAuth, and `list_orders` answered. Neon's `pg_stat_activity` showed the app role (`stockroom_app`) connected to `step14`, and no step connected to `neondb` any more.
- `neondb` and `tenant_enterprise` are kept, unused, as a backup.

So a migration or a test write in one step can no longer change another step's data.

**After grading (14 December 2026, tag `step-14-done-v2`).** The Board graded this step at `step-14-done` (6 December), which was tagged before this change, so it still showed the shared `neondb`. The change was live, but `wrangler.jsonc`'s comments and `.env.example` still named `neondb` and `tenant_enterprise`. I corrected `wrangler.jsonc`'s comments and `.env.example`; no code, Hyperdrive ID or data changed. Checked again the same day:

- `wrangler hyperdrive list`: `learn-mcp-step-14` reaches `step14` and `learn-mcp-step-14-enterprise` reaches `step14_enterprise`, the IDs in `wrangler.jsonc`.
- In both databases (read-only queries as the owner): the copied data (859 orders across 4 companies in `step14`, 8 in `step14_enterprise`), all 14 migrations, row-level security forced on all 12 tables, and `stockroom_app` allowed to connect.
- Live: `/` returns 200 and `/mcp` without a token returns 401.

## Reflection

- **What I learned:** I learned to run the same report as a task, so the app can follow and cancel it.
- **What was hard, and how I got past it:** No Neon branch was left, so I used step 13's branch.
- **What I will learn next on my own:** I will learn about Events.
