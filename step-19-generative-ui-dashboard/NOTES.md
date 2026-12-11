# Step 19: The Intent-Driven Sales Dashboard

Live MCP URL: https://learn-mcp-step-19.alishbafatima25.workers.dev/mcp

## What this step adds

A copy of the step 18 server where the screen follows what the user asks. Nobody picks a menu item: the model reads the request, picks one of six approved widgets (or composes a dashboard from a fixed list of panels), and the server fills it with the signed-in company's live Neon data.

- **Two new read-only tools** (34 tools in all, `src/dashboard.ts` and `src/server.ts`):
  - `get_sales_kpis` (from, to): the **KPI card**. It shows revenue, orders, units and average order for the period, each against the period of the same length just before (with ▲/▼ %). It also shows the playbook's monthly revenue target × months with % reached, a straight-line projection while the period is still running, and the top product and customer.
  - `show_sales_dashboard` (panels, optional from/to and title): one **dashboard** screen built from the panels the model picks, in the order it picks them, 1 to 6 of them, from a closed list:
    - `kpis`, `trend`, `top_products`, `top_customers` and `recent_orders` (the latest 5) come from Neon;
    - `draft` (the user's own draft order) comes from the user's Durable Object, never a copy;
    - `imports` (the user's own latest imports, with lines done, not imported and still pending) and `reports` (the company's latest report runs) come from Neon.
    
    Every list panel is capped at 5 rows, and the server totals the numbers, so the widget gets only what it draws.
- **A widget library** (`widgets/lib.tsx`). `Card`, `KpiRow`, `BarChart`, `DataTable` (rows that expand), `Field` and `ReportSummary` share one theme (`widgets/styles.css`, with the host's colours). All six widgets are built from them:

  | Widget | `ui://` | Opened by |
  | --- | --- | --- |
  | KPI card (new) | `kpi-card.html` | `get_sales_kpis` |
  | Dashboard (new) | `dashboard.html` | `show_sales_dashboard` |
  | Sales chart | `sales-chart.html` | `get_sales_summary` |
  | Orders table | `orders-table.html` | `list_orders` |
  | Order form | `order-form.html` | `open_order_form` |
  | Sales report (task status) | `task-status.html` | `generate_sales_report`, `get_report_status` |

  Each widget and each tool description says what the screen is for and when to use another one instead, because the model chooses between them from those words alone.
- **The `monthly-sales-review` skill, 1.1.0**: a review is now three screens: the KPI card, then the six-month sales chart, then a dashboard of top products, top customers and latest orders. It still never opens the order form or the draft, imports or reports panels.
- **A 20-prompt dashboard eval** (`evals/dashboard.json`, `npm run evals:dashboard`). Each prompt has its expected tool, widget and key arguments. A list of panels is compared as a set, and the model is told today's date, so "last quarter" has one meaning. The contract test checks every case against `tools/list`, and `npm run evals:check` checks both sets.
- **`npm run check:live`** (`scripts/live-check.mjs`, from step 18's staging gate). It runs against the deployed Worker:
  - two new test users each sign up through the real OAuth flow, each alone in a new, empty company, and company A gets the sample data;
  - A sees its orders, SO-1042, its KPIs and its dashboard; B's KPI card and every dashboard panel are empty;
  - then both evals run through the Claude API's MCP connector as user A;
  - finally it deletes A's seeded rows.
- **Two new architecture rules** (ARCHITECTURE.md, `scripts/check-architecture.sh`, now 15 searches):
  - **A13:** no widget sets raw HTML (`dangerouslySetInnerHTML`, `innerHTML` and the like). Names, cities and import reasons are written by outsiders (book lesson 20.7).
  - **A14:** widgets reach the server only through the host's `callServerTool`, never `fetch`, so the server always resolves the company from the user's own token (lesson 20.4).
  
  I proved both fail on a deliberate crossing, then removed it.
- **Version 1.2.0**, in CHANGELOG.md. `GET /` says `learn-mcp-step-19 v1.2.0 (production)`.
- **CI** (`.github/workflows/step-19-ci.yml`):
  - on every push: `checks` (retrieval eval, architecture, typecheck, both eval sets fit the tools) and `tests` (the whole suite, cross-tenant included);
  - on a push to `main`: `deploy-production`, which waits for my approval in the `production` environment, then migrates, deploys tagged `v1.2.0` and smoke-checks.
  - The first run (9 December) was cancelled before production. On 10 December the tests job got 60 minutes instead of 45 (the suite takes about 35 to 45 minutes on the free Neon compute), and [run 48560815605](https://github.com/AlishbaFatima12/learn-mcp/actions/runs/48560815605) passed: checks, the full suite, then deploy-production after I approved it. Afterwards `/` returned 200 and `/mcp` without a token 401.

## The dashboard design: ten intents

| # | What the user says (intent) | Tool, and skill | Screen |
| --- | --- | --- | --- |
| 1 | "How did we do last quarter?" (performance) | `get_sales_kpis` | KPI card |
| 2 | "Are we on track for our target this month?" (target) | `get_sales_kpis` (the playbook target is in it) | KPI card |
| 3 | "Chart our revenue month by month" (trend) | `get_sales_summary` group_by month | Sales chart |
| 4 | "Which products / customers brought in the most?" (ranking) | `get_sales_summary` group_by product or customer | Sales chart |
| 5 | "Show November's orders with basmati in them" (detail) | `list_orders` with filters | Orders table |
| 6 | "Give me the form, I'll type the order" (entry) | `open_order_form` → `create_order` | Order form |
| 7 | "Build the full 2026 sales report" (long job) | `generate_sales_report` (a Task) / `get_report_status` | Sales report |
| 8 | "My morning overview" (overview) | `show_sales_dashboard` kpis, trend, recent_orders | Dashboard |
| 9 | "What's still pending for me?" (pending) | `show_sales_dashboard` draft, imports (and reports) | Dashboard |
| 10 | "Do the monthly sales review for November" (review) | the `monthly-sales-review` skill → `get_sales_kpis`, `get_sales_summary`, `show_sales_dashboard` | KPI card, sales chart, dashboard, then a written review |

## Tenant isolation

- Neither new tool has a company or user argument. Both run inside `withTenantDb()`, so row-level security and the `org_id` filter apply to every panel. The draft panel reads only the caller's own Durable Object (`org:<orgId>:user:<userId>`), and the imports panel lists only imports the caller started.
- New cross-tenant tests (`test/tenancy/cross-tenant.test.ts`, "the dashboard stays inside its company"):
  - each company's KPI card and dashboard add up to its own orders only, and each company's report panel shows its own report, never the other's;
  - a `org_id`, `user_id` or `company` added to the arguments is ignored, and the caller's own company answers;
  - the draft panel never shows the other company's draft.
- `test/dashboard.test.ts` also proves a colleague in the same company sees no one else's draft.
- **Own resources, nothing shared with step 18.** The D1 `learn-mcp-step-19-auth` holds the sign-in accounts copied from step 18, and the dump was deleted. KV, the four queues, the Workflow, the Durable Object namespace, rate-limit namespace 1019 and two Hyperdrive configs (query caching off, as `stockroom_app`) are all new.
- **Own Neon databases**, `step19` and `step19_enterprise` on branch `step-13`. `npm run db:copy` (`scripts/copy-database.mjs`) copied them from step 18's production databases: it migrates the target, deletes its rows children first, copies every table in foreign-key order and resets the sequences. It refuses any target whose name isn't `step19…`. So a step 19 migration can never break step 18 while it is graded.

## Run, test, deploy

```bash
npm ci
cp .dev.vars.example .dev.vars    # new BETTER_AUTH_SECRET and CONFIRM_STATE_KEY for local use
cp .env.example .env              # NEON_PROJECT_ID, APP_DB_PASSWORD, local strings for step19*
npm run typecheck
npm run check:architecture
npm run evals:check
npm test                          # throwaway test_* databases on step-13, dropped at the end
npm run deploy                    # build widgets and skills, then wrangler deploy
npm run smoke -- production
npm run check:live                # needs ANTHROPIC_API_KEY in .dev.vars for the evals (or --skip-evals)
```

**Tests, 9 December 2026:**
- `npm run typecheck` is clean.
- `npm run check:architecture` passes: 15 searches, 0 crossings.
- `npm run evals:check` passes: 30 + 20 cases fit 34 tools.
- **Full `npm test` in one run** (19:32 to 20:00 PKT): **17 files, 217 of 217 passed** (exit 0). It ran on throwaway databases `test_20261209143145` and `test_dedicated_20261209143145` on `step-13`, both dropped at the end. No other suite was on the compute.

**Deployed on 9 December 2026:**
- `learn-mcp-step-19` **v1.2.0**, version `c46dae5e`, with its own new secrets `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` (stored as secrets, uploaded from a temporary file that was deleted straight after).
- `npm run smoke -- production` passed:
  - `GET /` is 200 and says `learn-mcp-step-19 v1.2.0 (production)`;
  - `POST /mcp` without a token is 401 with the resource metadata;
  - both discovery documents are 200.

## Live test

I typed these myself in each client, connected to the URL above, in a new chat. `claude.png` and `chatgpt.png` show two different intents opening two different widgets.

| Client | Prompt | Tool and widget that showed |
| --- | --- | --- |
| Claude | How did we do last quarter? | `get_sales_kpis` opened the **KPI card** for 2026-07-01 to 2026-09-30 compared with the quarter before: revenue PKR 873,620 (up 5.7%), 35 orders (down 12.5%), 58.2% of the PKR 1.5M target, top product Sella Rice 10kg, top customer Karachi Foods. Claude then added the **sales chart** (`get_sales_summary`, by month) on its own. |
| Claude | Give me my morning overview: the key numbers, the monthly trend and the latest orders. | `show_sales_dashboard` opened the **dashboard**, "Morning overview", with three panels: key numbers (the last 30 days compared with the 30 before), revenue by month, and the latest orders. |
| Claude | Who are my top customers and best-selling products this year? | `show_sales_dashboard` again, with a **different layout**: top customers and top products for 2026. |
| Claude | What's still pending for me? My draft order and my imports. | The dashboard with the draft and imports panels: no open draft, and the three imports of 6 December finished. Claude spotted that two 120-row imports on the same day may be the same file imported twice, which would double-count November. |
| ChatGPT | How did we do last quarter? | One prompt opened **three widgets**: `get_sales_kpis` (the **KPI card**, the same figures as in Claude: PKR 873,620, up 5.7%, 35 orders), `get_sales_summary` (the **sales chart**, April to September) and `show_sales_dashboard` (a **dashboard**, "Q3 2026 review", with top products and top customers). ChatGPT then wrote its own report in the chat, using the same numbers. |
| ChatGPT | Give me my morning overview: the key numbers, the monthly trend and the latest orders. | `show_sales_dashboard` opened the **dashboard**, "Morning overview", with the same figures as in Claude: PKR 1,882,100 for 2026-11-09 to 2026-12-08 (up 126.1%), 200 orders, 188.2% of target. |

**What I noticed about ChatGPT:** its own report called the data "Karachi Foods company data". Karachi Foods is a customer, not my company (Lahore Distributors). The widgets themselves were right, because they show only what the server returns. So the model's prose can be wrong even when the server's data is right, and the widgets are the source to trust. `chatgpt.png` shows the two intents (the KPI card for "last quarter", the dashboard for "morning overview"). `chatgpt-2.png` shows the sales chart and ChatGPT's own report, and `chatgpt-3.png` the morning-overview numbers and the Q3 dashboard.

## Evaluation

`npm run evals:dashboard`, 9 December 2026, claude-opus-5-5, tools from the contract snapshot (part 1, which tool the model picks):

- **Dashboard set: 20 of 20.** Every KPI, trend, ranking, detail, form, report, overview and pending prompt chose its expected tool. The review prompt loaded the `monthly-sales-review` skill first. Details are in `evals/dashboard-results-auto.md`.
- **The step 17 set: 28 of 30, above the baseline of 27.** The two new tools took no prompt away from the older ones. The two misses were known ones: "submit my draft" looked at the draft first (`view_draft`), and the long-report prompt answered without a tool.
- **`npm run check:live` against the deployed Worker, 9 December 2026: 17 of 17 checks passed.**
  - **Cross-tenant, over the real `/mcp`:** two new test users in two new companies, and company A gets the sample data. A sees its orders, SO-1042, its KPIs, top products and latest orders. B sees none of A's orders, gets "no order" for SO-1042, and B's sales summary, KPI card and every dashboard panel are empty. Each member list shows only its own user. A's sample rows were deleted at the end.
  - **Both evals, part 2, through the Claude API's MCP connector as user A (Claude calling the live server):**
    - dashboard set: part 1 20 of 20, **part 2 17 of 19** (`evals/dashboard-results-auto.md`);
    - step 17 set: part 1 28 of 30, **part 2 15 of 17** (`evals/results-auto.md`).
  - The four part 2 misses are all `get_import_status` and `get_report_status`, for a brand-new user who has started no import and no report. Both tools answered with a "none found" error, which is right for that user, but the script counts any error as a fail. The tool choice was right every time.
  - The two test users stay in the D1 sign-in database. Each owns nothing but an empty company.
- **By hand in Claude and ChatGPT:** see "Live test" above, and section H of `TEST-PLAN.md`.
- **`evals/results-manual.md`** is step 17's sheet, copied with the step. Its 6 filled rows are step 17's manual results; I did not run a new 30-prompt manual pass in step 19. Step 19's hand testing is the "Live test" section above.

## Where generative UI helped, and where a fixed UI is better

_Draft from the build and the eval; check it against what Claude and ChatGPT showed in the live test._

**It helped where the question decides the screen.**
- "How did we do last quarter?" needs headline numbers with a comparison, while "which products sold most?" needs a ranking. One fixed page would show both every time, or make the manager click to the right tab. The model picked the KPI card or the chart from the words alone (20 of 20 in the eval).
- Questions that cut across features were the biggest win. "What's pending for me?" is one sentence for the user but three stores for the server: the draft in a Durable Object, imports and reports in Neon. A fixed UI would need a page designed for that exact question. Here the model composed it from panels.
- The skill made a repeated ritual (the monthly review) the same three screens every time, without hard-coding a page.

**A fixed UI is better where the screen must not vary.**
- **Entering an order.** The order form is a fixed widget on purpose. Fields, validation and the confirmation must be the same every time, and the server checks everything again.
- **A screen people compare day to day.** A morning overview that changes its panels with the wording is harder to read than one that never moves. A team that checks the same numbers daily is better served by a fixed panel list (the skill comes close) or a pinned dashboard.
- **Audit and approval screens**, such as a report awaiting approval: these should look the same for every approver, so the sales report widget is fixed and only opened by its tools.

**What kept it safe:**
- the model chooses only from approved widgets and a closed list of panels, never writes HTML;
- widgets render data as text (A13) and reach the server only through the host with the user's own token (A14);
- every panel is scoped by the token's company, never by anything the model or the widget sends.

## Skipped or done by hand

- **No Neon branch `step-19`.** The project already has all 10 of the free plan's branches, so this step uses branch `step-13` with its own databases (`step19`, `step19_enterprise`).
- **One production Worker, no staging.** Step 18 proved the dev → staging → production path. Step 19 runs the cross-tenant check against production with throwaway test users instead (`npm run check:live`). Each user is alone in an empty company, so neither can see any real company's data.
- **Done outside the code:**
  - created the resources above;
  - copied the sign-in accounts from `learn-mcp-step-18-auth`;
  - copied the Neon databases with `npm run db:copy`;
  - set new production secrets `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` (different from step 18's and from `.dev.vars`);
  - ran every Wrangler, Neon and npm command with `NODE_OPTIONS=--dns-result-order=ipv4first`.
- **GitHub:** the `production` environment and the repository secrets are the ones step 18 uses.


## Reflection

- **What I learned:** In step 19 the dashboard was created with all possible options, for all possible scenarios, with safety and security kept in mind.
- **What was hard, and how I got past it:** The hardest part was that the dashboard allows 6 panels, and the live check asked for 7. I fixed it by designing 2 dashboards instead of one.
- **What I will learn next on my own:** I will work with a real client.
