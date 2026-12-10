# Changelog

What changed for the people and AI apps that use Stockroom's sales assistant, one entry per release. The version is in `package.json`; RELEASE.md says how to pick it. Newest first.

## 1.3.1 (step 20, 10 December 2026)

- The upgrade through Stripe Checkout (URL-mode elicitation) now waits up to 30 minutes for the user to pay and return, as long as the upgrade link lasts, instead of the 5 minutes of a typed confirmation.
- `start_sales_report` and `generate_sales_report` are marked `costly` in the tool policy: they ask first when a report uses a quarter or more of the monthly units.

## 1.3.0 (step 20, 10 December 2026)

- Plans and billing, Stripe in **test mode** only: Free (100 usage units a month), Pro (2,000, bulk imports, $19 a month) and Team (10,000, $79 a month), stored in Neon (`plans`, `company_plans`, migrations 0015 and 0016).
- Every tool call is checked against the company's plan and counted (1 unit) in the company's own Durable Object (`org:<orgId>`) before it runs; a reached limit returns a clear message with when it resets and, for owners and admins, an upgrade link that opens Stripe outside the chat. Sales reports use 5 units per month covered and imports 1 per 10 rows; one that uses a quarter of the monthly limit or more asks the user to confirm first (form elicitation, or the two-call fallback). Bulk imports are on paid plans only.
- Two new tools: `get_my_plan` (plan, usage, reset date and, for owners and admins, the upgrade link; with the new plan-and-usage widget) and `upgrade_plan` (owners and admins: a URL-mode elicitation to Stripe Checkout, or a plain link in apps without it). Neither counts against the limit.
- `POST /stripe/webhook`: verifies Stripe's signature on the raw body, refuses live-mode events, finds the company only from our own checkout record (never Stripe metadata), applies each event once and ignores an event older than the last one applied. `GET /billing/upgrade` re-checks the person's role and creates the Checkout session for their company.
- Queued imports and running reports stop at their next run-time check if the company's plan dropped below the plan they were started under.
- `UPGRADE_IN_CHAT` (`"on"` / `"off"`): `"off"` is the setting for a listed ChatGPT plugin (no upgrade tool, prices or checkout links in the chat; the same limits).
- Architecture rules A15 (no Stripe metadata or `client_reference_id` in `src/`) and A16 (plan and usage checked on every call), and A6 now covers the two Stripe secrets.
- Its own Neon databases, `step20` and `step20_enterprise` (copied with `npm run db:copy`), and one production Worker, `learn-mcp-step-20`.

## 1.2.0 (step 19, 9 December 2026)

- The intent-driven sales dashboard. Two new read-only tools: `get_sales_kpis` (the KPI card: revenue, orders and average order against the period before, the playbook's target, a projection for a running period) and `show_sales_dashboard` (one screen composed from the panels the model picks: kpis, trend, top_products, top_customers, recent_orders, draft, imports, reports).
- Every widget is now built from one library (`widgets/lib.tsx`: Card, KpiRow, BarChart, DataTable, Field, ReportSummary) with one theme. Widget and tool descriptions say what each screen is for.
- The `monthly-sales-review` skill (1.1.0) now draws three screens: KPI card, sales chart, dashboard.
- A 20-prompt dashboard eval (`evals/dashboard.json`, `npm run evals:dashboard`), and `npm run check:live` (the cross-tenant check over the deployed `/mcp`, then both evals through the MCP connector).
- Architecture rules A13 (no widget sets raw HTML) and A14 (widgets reach the server only through the host).
- Its own Neon databases, `step19` and `step19_enterprise` (copied with `npm run db:copy`), and one production Worker, `learn-mcp-step-19`.

## 1.1.0 (7 December 2026)

The first release through staging and production.

### Added
- Three environments, each with its own sign-in database, settings cache, queues, report Workflow, per-user state and Neon databases: dev, staging (`learn-mcp-step-18-staging`) and production (`learn-mcp-step-18`).
- `GET /` shows the release and the environment, for example `learn-mcp-step-18 v1.1.0 (production)`, and the MCP server reports the same version to clients.
- A release pipeline: tests on every push; staging on every push to `main`; a release gate on staging (a cross-tenant check and the evals); production only after a person approves.

### Changed
- Nothing in the tools: the 32 tools, their arguments and their four widgets are the same as in 1.0.0, so no app needs to reconnect for this release beyond adding the new production URL.

### Rollbacks
- 7 December 2026, staging only: practice rollback from `v1.1.1-practice` to `v1.1.0` (a drill, no fault).

## 1.0.0 (steps 1 to 17)

The server as built in steps 1 to 17, deployed by hand from a laptop, one Worker per step.
