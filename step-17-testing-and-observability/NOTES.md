# Step 17: Testing, Evals and Observability

Live MCP URL: https://learn-mcp-step-17.alishbafatima25.workers.dev/mcp

## What this step adds

A copy of the step 16 server that proves itself on every change and shows what it does once it's live.

- **Structured logs for every tool call** (`src/security.ts`, in the tool gate every tool already goes through). One JSON object per call: `event: "tool_call"`, `tool`, `kind`, `orgId`, `userId`, `role`, `tier`, `client`, `outcome`, `errorType`, `durationMs`, `requestId`.
  - It never logs tokens, arguments, results, emails or names. `logInfo` and `logError` now write one JSON object per line, still redacted.
  - **Step 16 follow-up:** a refused confirmation now logs the codec's reason as `errorType` (`confirmation_bind`, `confirmation_expired`, `confirmation_mac` or `confirmation_malformed`). Next time ChatGPT's two-call token is refused, the log says why. The audit entry keeps its step 16 shape.
  - A tool that throws still gets its log line and audit entry (`errorType: exception_<ErrorClass>`).
- **Traces** (`src/observability.ts`, `withSpan`, on the runtime's `tracing.enterSpan`). Logs and traces are turned on in `wrangler.jsonc`, with every request sampled. The custom spans are:
  - `mcp.tool <name>`, one per tool call;
  - `neon.connect` and `neon.transaction`, for each tenant transaction;
  - `queue.send order-imports`, `queue.send events` and `queue.consume <queue>`;
  - `workflow.create sales-report`.

  Span attributes hold only IDs, counts and outcomes.
- **`OBSERVABILITY.md`**: what is recorded, and where to look in the Cloudflare dashboard for each kind of problem.
- **New tests**, run in the Workers runtime by Cloudflare's Vitest plugin like the rest:
  - `test/observability.test.ts` (8 tests). There is one log line per call, with the right fields. No token, email or argument appears in it. It covers refusal reasons, `forbidden` and `confirm_asked`, and the span helper.
  - `test/tools-contract.test.ts` (2 tests). `tools/list` must equal `evals/tools.snapshot.json`, so a reworded description fails the build until the snapshot is updated on purpose. Every eval case must name a real tool, real argument names and that tool's widget.
- **Evals** (`evals/`):
  - `tool-choice.json` holds 30 realistic prompts from managers and staff. Each has the expected tool, the arguments that matter and the expected widget, plus `also_ok` and `connector` flags.
  - `npm run evals` (`scripts/run-evals.mjs`) runs in two parts, with the Anthropic SDK. Part 1 is choice-only: the real tool definitions go to the Messages API, and the script reads the `tool_use` block. Part 2 is a read-only run through the MCP connector, with an allowlist of only the `readOnlyHint` tools, and it reads `mcp_tool_use` and `mcp_tool_result`. It writes `results-auto.md`.
  - `npm run evals:check` checks the eval set against the tools without calling a model. CI runs it.
  - `results-manual.md` is the sheet for the manual pass (30 prompts × Claude and ChatGPT, first and final).
    - **How much of the manual pass I did:** in **Claude**, 25 of the 30 prompts (all except #8, 12, 13, 14 and 18); 19 of them were run on 11 December 2026. In **ChatGPT**, 23 of the 30 (all except #13, 17, 18, 23, 26, 28 and 30); 17 of them were run on 11 December 2026. In those 17, ChatGPT showed a draft with a product the catalogue does not have (#9, 10 and 12), which I marked as fails, and for #8 and #11 my screenshots do not show the final result. For #27, ChatGPT said the currency changed to USD, but when I checked with `get_company_settings` afterwards it was still PKR and had never been updated, so that is a fail too. ChatGPT shows the tool name only when a widget opens, so for rows without a widget I judged by the result, which can be wrong, as #9 and #27 show. The results are in the sheet; an empty cell is a prompt I did not run by hand in that client. All 30 prompts were also run automatically against the live server: 28 of 30 by choice and 12 of 17 through the MCP connector (`results-auto.md`).
  - `TOOL-REVIEW.md` lists 7 overlap proposals across the whole tool set, for me to decide. Nothing is changed yet.
- **`ARCHITECTURE.md` and `scripts/check-architecture.sh`**: twelve boundaries (A1 to A12). Nine of them are checked by 13 searches that fail the build, naming the rule, file and line. The other three are checked by tests. The check fails closed: a missing folder, a failed grep, or a rule whose search no longer matches its own allowed file all stop it.
- **CI** (`.github/workflows/step-17-ci.yml`), on every push:
  - a `checks` job: the retrieval eval, the architecture check, the typecheck from a fresh clone, and `evals:check`;
  - a `tests` job: the whole suite, including the cross-tenant suite and the tool contract test.

### The architecture check's deliberate failure

I added `import { Client as RawClient } from "pg";` to `src/sales.ts` (a tool module) without committing it, and ran `bash scripts/check-architecture.sh`:

```text
FAIL [A1 only src/db.ts imports the database driver] src/sales.ts:2: import { Client as RawClient } from "pg"; // DELIBERATE: crosses rule A1 (undone below)
Architecture check FAILED: 1 line(s) cross a boundary in ARCHITECTURE.md.
Move the code behind the module the rule allows. If the rule itself is wrong, change ARCHITECTURE.md and this script in a separate commit, reviewed on its own.
exit 1
```

Then I undid the edit (`src/sales.ts` is identical to step 16's again), and the check passed: "Architecture check passed: 13 searches, 0 lines cross a boundary in ARCHITECTURE.md."

**The first run failed on code I hadn't changed**, and I decided the rule was wrong both times, not the code:
- **A2 (transactions):** it flagged `ROLLBACK TO SAVEPOINT import_line` in `src/imports.ts`. That runs inside the transaction `forTenant` already opened, with the company set, so it can't start a transaction without the tenant. I narrowed A2 to allow `SAVEPOINT` / `ROLLBACK TO SAVEPOINT`.
- **A8 (console):** it flagged `src/widgets.generated.ts`, the git-ignored bundle of the React widgets. The check now skips `*.generated.ts` build output.

## Tenant isolation

- **The cross-tenant suite** (`test/tenancy/`, plus `test/security.test.ts` and `test/hardening.test.ts`) is unchanged from step 16 and now runs in CI on every push, in the `tests` job. It covers a shared company and a dedicated (enterprise) company on their own databases.
- **The architecture check** guards the isolation boundaries on every push:
  - only `src/db.ts` opens a transaction, sets `app.tenant_id` or loads the driver;
  - Durable Object names come only from `tenantObjectName()`;
  - KV is used only by `src/settings.ts`;
  - no tool input schema takes a company or user ID.
- **Logs and spans** carry `orgId`, so a problem can be filtered to one company, but never another company's data. The log test proves a call's line has no token, email or arguments.

## Run, test, deploy

```bash
npm ci
cp .dev.vars.example .dev.vars    # then set BETTER_AUTH_SECRET and CONFIRM_STATE_KEY
cp .env.example .env              # NEON_PROJECT_ID, APP_DB_PASSWORD, local Hyperdrive strings (stockroom_app on step-13)
npm run typecheck
npm run check:architecture        # the boundaries in ARCHITECTURE.md
npm run evals:check               # the eval set fits the tools (no model called)
npm test                          # throwaway test_* databases on step-13, every test, databases dropped
npm run evals                     # optional: Claude API credentials needed, costs a little
npm run dev
```

Deploy: `npm run deploy`, done 7 December 2026 (version `f158e395`).
- **Checks:**
  - `/` returns 200, and `/mcp` without a token returns 401 with a `WWW-Authenticate` header pointing at the protected-resource metadata.
  - Both discovery documents return 200: `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server/api/auth`.
  - The D1 has the copied accounts: 2 users, 2 members, 2 companies and 1 tenant row.
- **Secrets:** `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` are set with `wrangler secret put`.
- **Why the deploy kept failing:** from this machine, IPv6 connections to Cloudflare time out while IPv4 works. Wrangler failed with "fetch failed" eleven times until I ran it with `NODE_OPTIONS=--dns-result-order=ipv4first`. That is probably also why the Neon API "could not be reached" in step 16.

Tests:
- `npm run typecheck` is clean.
- `npm run check:architecture` passes: 13 searches, 0 crossings.
- `npm run evals:check` passes: 30 cases fit 32 tools.
- **CI on GitHub** (`step-17 CI` run #1, commit `2928768`, 7 December 2026): both the `checks` job and the `tests` job passed. That's 16 test files and 205 tests, in 27 minutes 28 seconds (`ci.png`).
- **Full `npm test` on 7 December 2026:** 16 files and 205 tests, all passed, in 18 minutes (1,075 s). This is step 16's 195 tests plus the 10 new ones in `test/observability.test.ts` and `test/tools-contract.test.ts`. It ran on throwaway databases `test_20261207104440` and `test_dedicated_20261207104440` on branch `step-13`, and both were dropped at the end.
- **No dropped Neon connection this time,** so there was no rerun. The run used `NODE_OPTIONS=--dns-result-order=ipv4first` (see Deploy below).

Resources of this step only:
- D1 `learn-mcp-step-17-auth`: the auth migrations, plus the sign-in accounts copied from step 16
- KV `learn-mcp-step-17-cache`
- Hyperdrive `learn-mcp-step-17` and `learn-mcp-step-17-enterprise` (query caching off), on Neon branch `step-13`
- Queues `learn-mcp-step-17-order-imports`, `learn-mcp-step-17-order-imports-dlq`, `learn-mcp-step-17-events` and `learn-mcp-step-17-events-dlq`
- Workflow `learn-mcp-step-17-sales-report`
- Rate-limit binding `TOOL_CALLS` (namespace 1017)
- Secrets `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY`
- Workers Logs and traces on (`observability` in `wrangler.jsonc`)
- CI: `.github/workflows/step-17-ci.yml`

## Live test

I typed these in each client, connected to the live URL above. The screenshots `claude.png` and `chatgpt.png` show the two chats. `ci.png` shows the passing CI run, `evals.png` the automated eval results, and `trace.png` the Cloudflare trace of Claude's `get_report_status` call. That trace runs from the POST to `/mcp` through the D1 role check, the `mcp.tool get_report_status` span, the Neon transaction, the Workflow status RPC and the audit write to the Durable Object.

| Client | Prompt | What showed |
| --- | --- | --- |
| Claude | How did we do in March 2026? Show me sales by product. | Three sales charts (by month, by product, by customer) and the March orders table. PKR 312,050 from 13 orders and 250 units, 1% up on February and PKR 187,950 short of the PKR 500,000 target. Sella Rice 10kg led with PKR 93,600. |
| Claude | List the latest orders from Test Shop. | `list_orders` twice ("Test Shop", then "Test"): no orders match. It named the real March customers and offered another search. |
| Claude | I need to place an order for a shop. Open the order form for me. | The order form widget, with the 11 customers and 16 products. Afterwards I placed order SO-1401 (Karachi Foods, PKR 1,620) through it. |
| Claude | Generate a sales report for the 18 months up to the end of 2026, and let me know when it's done. | It asked which period first, because reports start on 1 January, and I picked Jan 2025 to Dec 2026. `generate_sales_report` ran as a task, and the card showed PKR 5,497,820, 401 orders and 3,730 units, awaiting approval. It also pointed out that November 2026 (PKR 2,445,120) looks wrong. |
| Claude | What's new since this morning? Did I miss anything? | `list_recent_events`, then today's orders: SO-1401, plus the report waiting for approval. It said I'm not subscribed to alerts. |
| ChatGPT | How did we do in March 2026? Show me sales by product. | `get_sales_summary` ran, but the widget "timed out". ChatGPT drew its own chart and table with the same figures (PKR 312,050, 13 orders, 250 units). |
| ChatGPT | List the latest orders from Test Shop. | `list_orders`: no matching orders, and it asked whether the name is right. |
| ChatGPT | I need to place an order for a shop. Open the order form for me. | The first time, the widget timed out. Asked again in the same chat, the order form opened. |
| ChatGPT | Generate a sales report for the 18 months up to the end of 2026, and let me know when it's done. | No tool call. It planned a report from 1 July 2025 and asked me to confirm. This is the same miss as the automated eval. |
| ChatGPT | What's new since this morning? Did I miss anything? | Recent events: "None received", and no subscriptions. It listed my pending items and suggested turning on alerts. |
| ChatGPT | What's the biggest discount I'm allowed to give a customer? | Up to 10% on my own, more only with the Sales Manager's written approval, and an extra 2% for 50 or more cartons. It cited the discount policy lines 1, 2 and 4. |

What this shows:
- **Tool choice:** both apps picked the right tool for most prompts, as in the automated run (27 of 30).
- **The overlapping report tools:** "18 months … let me know when it's done" is the weak spot in every run. The automated eval and ChatGPT both stopped to ask instead of starting the task. Claude asked too, then used `generate_sales_report`. Merging `start_sales_report` into `generate_sales_report` (proposal 2 in `evals/TOOL-REVIEW.md`) is the fix to try first.
- **ChatGPT widgets:** two widgets timed out in ChatGPT although the tool answered, and one worked on a retry. Claude showed every widget. Watching the widget load time in the traces is a follow-up.
- **Not typed:** the discount question in Claude.
- **Real data changed:** order SO-1401 was placed for real on the live data through the order form.

## Skipped or done by hand

- **Automated eval, part 1 only (7 December 2026):** `npm run evals` with `claude-opus-5-5`, about 360,000 input tokens. 27 of 30 passed (`evals/results-auto.md`). The three misses:
  - `best-customers` ("five best customers by revenue"): it chose `list_orders` instead of `get_sales_summary` grouped by customer. This is a real gap: the summary tool's description doesn't say it can rank customers.
  - `submit-draft`: it chose `view_draft` first. That's a cautious first step before submitting, and the script only scores the first call, so I count it as acceptable.
  - `long-report-task`: it called no tool and asked a question, because `start_sales_report` and `generate_sales_report` overlap. This is proposal 2 in `evals/TOOL-REVIEW.md`, so the eval confirms it.
  - On 7 December, part 2 (through the MCP connector) didn't run: it needs an access token for a test user of the live server, in `EVAL_MCP_TOKEN`.
- **Automated eval, both parts, live (9 December 2026):** `npm run evals` against the live server above, with `EVAL_MCP_URL` and `EVAL_MCP_TOKEN` set.
  - **How the token was made:** a new throwaway test user signed in through the real OAuth flow (client registration, PKCE, sign-up, consent, token), using step 19's `scripts/test-users.mjs`. The user is alone in a new, empty personal company. The token stayed in memory and was never printed or saved.
  - **Part 1 (choice): 28 of 30.** The same misses as before, `submit-draft` and `long-report-task`. `best-customers` now chose `answer_business_question`, which is also allowed.
  - **Part 2 (the real MCP connector, Claude calling the live server): 12 of 17 connector-safe cases passed.** Four of the five misses are lookups that need data the empty test company doesn't have: `one-order` (no SO-1042), `import-status` (no import), `report-status` (no report) and `inactive-customers`. Each tool returned an error, which is the expected answer for a company with no data, but the script counts it as a fail. The fifth, `best-customers`, chose `list_orders` again: the gap `evals/TOOL-REVIEW.md` already names.
  - I chose not to copy sample data into the test company, because at the time step 17's database (`neondb`) was shared with steps 13 to 18 (it has its own since 10 December, see "Own databases"). Step 18's release gate seeds its test company first, on its own staging database, so it can run those cases with data.
  - Results are in `evals/results-auto.md`, which replaces the part-1-only run of 7 December.
- **Tool set changes:** `evals/TOOL-REVIEW.md` proposes 7 changes. None was made; each is mine to decide after the manual pass.
- **Architecture rules:** proposed from what the code does today (`ARCHITECTURE.md`). They are mine to confirm rule by rule. The two first-run decisions (A2 savepoints, generated files) are recorded above.
- **CI secrets:** the `tests` job needs three repository secrets: `NEON_API_KEY`, `NEON_PROJECT_ID` and `APP_DB_PASSWORD` (Settings > Secrets and variables > Actions). Without them the job fails and says why.
- **No Neon branch `step-17`.** The project has all 10 of the free plan's branches. Step 17 adds no Neon migration, so, like steps 14 to 16, its Hyperdrive configs point at branch `step-13`, and `npm test` uses throwaway `test_*` databases there.
- **Upgraded Wrangler 4.170.0 to 4.171.1 and `@cloudflare/vitest-plugin` 1.10.2 to 1.10.4.** The older runtime only accepted compatibility dates up to 2026-12-06, and this step's date is 2026-12-07. Also added `@anthropic-ai/sdk` 1.17.0 for the eval script. All three are pinned.
- **Done outside the code:**
  - The sign-in accounts (user, account, organization, member and tenant tables) were copied from `learn-mcp-step-16-auth` into `learn-mcp-step-17-auth` with `wrangler d1 export --no-schema` and `d1 execute --remote`. The dump file was deleted afterwards.
  - `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` were generated fresh and set with `wrangler secret put`.
  - The Cloudflare API dropped several times from this machine ("fetch failed"), so resource creation and the deploy were retried.
- **Dashboard tour:** the logs, a trace and the metrics are viewed in the Cloudflare dashboard after the live tool calls, not by code.
- After deploying, connect the step 17 URL as a new app in Claude and ChatGPT (or click **Refresh tools**), and start a new chat.

## Own databases (10 December 2026)

Until 10 December 2026, steps 13 to 18 all read the same two Neon databases, `neondb` and `tenant_enterprise` on branch `step-13` (the free plan's 10 branches were used up). Now this step has its own, `step17` and `step17_enterprise`, on the same branch:

- **Copied** with step 19's `scripts/copy-database.mjs`: it migrates the new database, then copies every table in foreign-key order and moves the sequences on. Afterwards every table's row count was compared with the source, and all matched.
- **Re-pointed** this step's two Hyperdrive configs (`learn-mcp-step-17`, `learn-mcp-step-17-enterprise`) at them with `wrangler hyperdrive update <id> --database step17`. No code changed: the Hyperdrive IDs in `wrangler.jsonc` are the same, and only the database they reach changed, so the code at the `step-17-done` tag is what runs.
- **Checked live:** `/` returns 200 and `/mcp` without a token returns 401; a new test user signed in through OAuth, and `list_orders` answered. Neon's `pg_stat_activity` showed the app role (`stockroom_app`) connected to `step17`, and no step connected to `neondb` any more.
- `neondb` and `tenant_enterprise` are kept, unused, as a backup.

So a migration or a test write in one step can no longer change another step's data.

**After grading (14 December 2026, tag `step-17-done-v3`).** The Board graded this step at `step-17-done` (7 December), which was tagged before this change, so it still showed the shared `neondb`. The change was live, but `wrangler.jsonc`'s comments and `.env.example` still named `neondb` and `tenant_enterprise`. I corrected `wrangler.jsonc`'s comments and `.env.example`; no code, Hyperdrive ID or data changed. Checked again the same day:

- `wrangler hyperdrive list`: `learn-mcp-step-17` reaches `step17` and `learn-mcp-step-17-enterprise` reaches `step17_enterprise`, the IDs in `wrangler.jsonc`.
- In both databases (read-only queries as the owner): the copied data (860 orders across 4 companies in `step17`, 8 in `step17_enterprise`), all 14 migrations, row-level security forced on all 12 tables, and `stockroom_app` allowed to connect.
- Live: `/` returns 200 and `/mcp` without a token returns 401.

## Reflection

- **What I learned:** I learned and worked on evals, tests with 30 prompts, logs and architecture.
- **What was hard, and how I got past it:** Wrangler and Neon kept failing with "fetch failed" because of my PC's IPv6. A setting fixed it, and it worked.
- **What I will learn next on my own:** I will learn about the sales dashboard.
