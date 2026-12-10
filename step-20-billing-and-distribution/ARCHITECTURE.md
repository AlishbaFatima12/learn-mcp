# Architecture: the boundaries every change stays inside

From step 17 on, coding agents write most of this server's changes, and nobody reads every line. So the shape of the server is governed here, by a few boundaries, and `scripts/check-architecture.sh` fails any change that crosses one that a search can see. CI runs the check on every push (`.github/workflows/step-20-ci.yml`).

**Changing a rule:** a rule and the code it governs never change in the same commit. Propose the rule change on its own (this file and the script together), get it reviewed, merge it, then change the code. Otherwise a rule can quietly be bent to fit the code that broke it.

## The modules

| Module | Owns | Others may |
| --- | --- | --- |
| `src/index.ts` | The Worker's entry: routes, `/mcp` sign-in check, the tenant context per request, queue consumers | — |
| `src/tenant.ts` | **The tenant module.** Who is calling, for which company, with what role and tier (from the verified token and D1, once per request); every tenant-scoped name: `tenantKey()` for KV keys, `tenantObjectName()` for Durable Object names, `tenantEnvelope()` for background work | call its helpers |
| `src/db.ts` | **The tenant router and the only database door.** The Postgres driver, Hyperdrive bindings, `forTenant()` / `withTenantDb()`: one transaction per call with the company set by `set_config('app.tenant_id', $1, true)`. Step 20: `withBillingDb()` (billing lives in the shared database for every company) and `lookupBillingCompany()`, the webhook's one narrow lookup before it knows the company | call `withTenantDb()` and use the `Client` it hands them (type-only import of `pg`) |
| `src/security.ts` | The tool gate (`hardenTools`: policy, role, rate limit, fencing, redaction, audit) and the only console writer (`logInfo` / `logError`, which redact) | call `logInfo` / `logError` |
| `src/observability.ts` | Custom trace spans (`withSpan`) | wrap a call in `withSpan` |
| `src/auth.ts`, `src/auth-config.ts` | Better Auth, OAuth, `BETTER_AUTH_SECRET` | — |
| `src/confirm.ts` | Sealed confirmations, `CONFIRM_STATE_KEY` | call `confirmFirst` and friends |
| `src/settings.ts` | Per-company settings and their KV cache | call its functions |
| `src/billing.ts` | Step 20: plans and each company's plan (Neon, through `withBillingDb()`), the per-company usage meter (the company's Durable Object, `org:<orgId>`), the limit messages, the upgrade link page and the Stripe webhook handler | call `billingFor()`, `planDroppedReason()` |
| `src/stripe.ts` | Step 20: the only code that talks to Stripe or reads `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET`: Checkout sessions (test-mode keys only) and webhook signature checks | call `createCheckoutSession()`, `verifyWebhookRequest()` |
| `src/dashboard.ts` | Step 19: the dashboard's fixed panel list and the KPI and panel queries (Neon only; the draft panel comes from the user's Durable Object in `server.ts`) | call `salesKpis()` / `dashboardPanels()` with the `Client` from `withTenantDb()` |
| `src/server.ts` and the tool modules (`orders`, `sales`, `search`, `imports`, `reports`, `events`, `tasks`, `playbook`, `skills`, `company`, `user-state`) | Tools, resources and their logic | — |
| `widgets/` | React widgets, built into `src/widgets.generated.ts`. Step 19: every widget is built from the library in `widgets/lib.tsx` (Card, KPI card, table, bar chart, form field, report summary) | nothing from `src/` |

## The rules

Each rule says what it protects. "Checked" says how: **search** means `scripts/check-architecture.sh` fails the build; **test** means a test in `test/` fails.

| ID | Rule | Why | Checked |
| --- | --- | --- | --- |
| A1 | Only `src/db.ts` imports the database driver (`pg`, or any other Postgres driver). Other files may `import type { Client } from "pg"`. | A tool that opens its own connection skips the tenant setting, so row-level security would show it nothing (or, with an owner URL, everything). | search |
| A2 | Only `src/db.ts` opens or ends a transaction (`BEGIN`, `COMMIT`, `ROLLBACK`) or sets the tenant (`set_config`, `app.tenant_id`). `SAVEPOINT` / `ROLLBACK TO SAVEPOINT` may be used inside a `forTenant` transaction. | One place sets the company, per transaction (`true` = local), so a pooled connection never carries one company into another's request. | search |
| A3 | Only `src/db.ts` reaches a Hyperdrive binding (`HYPERDRIVE*`, `connectionString`). | The router picks the shared or the dedicated database from the tenant registry; a tool that picks its own could read the wrong tier. | search |
| A4 | Only `src/settings.ts` uses the KV cache (`CACHE`), with keys from `tenantKey()`. | Every cache entry starts `org:<orgId>:`, so no company reads another's cached settings. | search (the file); review (the key) |
| A5 | Every Durable Object is reached with a name from `tenantObjectName()` (`org:<orgId>` or `org:<orgId>:user:<userId>`), on the same line. | A name from tool input could open another user's drafts, events or audit log. | search |
| A6 | Secrets are read from `env` only where used: `BETTER_AUTH_SECRET` in `src/auth.ts`, `CONFIRM_STATE_KEY` in `src/confirm.ts`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` in `src/stripe.ts` (step 20). No other secret-shaped `env` value (`*SECRET*`, `*PASSWORD*`, `*TOKEN*`, `*API_KEY*`) is read in `src/`. | Fewer places that can leak a secret into a result or a log. | search |
| A7 | No tool input schema has a company or user ID field (`orgId`, `org_id`, `userId`, `user_id`, `organizationId`, `companyId`, `tenantId`, …). The only allowed line is the Workflow's internal `ConfirmationSchema` in `src/reports.ts`, which no tool receives. | The company and user come only from the verified token. A tool that takes them as input lets a prompt pick someone else's data. | search; tests list every tool's schema |
| A8 | Only `src/security.ts` writes to the console; everything else calls `logInfo` / `logError`. | Those two redact tokens, connection strings and secrets, and write one JSON object per line for Workers Logs. | search |
| A9 | `widgets/` never imports from `src/`; `src/` never imports from `test/` or `scripts/`. | Widgets run in the client's browser: server code there would ship to every user. Server code that imports tests or owner scripts would ship test-only paths. | search |
| A10 | Every tool has an entry in `TOOL_POLICY` (`src/security.ts`), and every tool goes through `hardenTools`. | One gate for role, rate limit, fencing, redaction, audit, logs and spans. | the server refuses to start; `test/hardening.test.ts` |
| A11 | Every business table has row-level security on `org_id`, and the Worker's role has no `BYPASSRLS`. | The second wall, if a query forgets a filter. | `test/tenancy/`, `test/security.test.ts` |
| A13 | No widget sets raw HTML (`dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`). | Product, customer and city names and import reasons are written by outsiders; rendered as React text, a name like `<img onerror=…>` shows as characters and runs nothing (book lesson 20.7). | search |
| A14 | Widgets reach the server only through the host (`app.callServerTool` in `widgets/shared.tsx`): no `fetch`, `XMLHttpRequest`, WebSocket, EventSource or beacon in `widgets/`. | The host sends the call with the user's own token, so the server resolves the company again; a widget can never choose whose data it gets (book lesson 20.4). | search |
| A15 | No code in `src/` reads or sends Stripe `metadata` or `client_reference_id` (step 20). The webhook finds the company and plan only from our own `checkout_sessions` record (or, for a subscription change, our `company_plans` record), through `lookupBillingCompany()`, then sets that company with `forTenant`. | Whoever creates a checkout can put any company or plan in metadata; a webhook that believed it would let one company buy (or cancel) another's plan. | search; `test/billing.test.ts` (a session recorded for A, metadata naming B, changes only A) |
| A16 | Every tool call is checked against the company's plan and monthly usage in `hardenTools` before the tool runs, counted in the company's own Durable Object (`org:<orgId>`); only `get_my_plan` and `upgrade_plan` are `metered: false`. Background work records the plan it was started under and stops if the plan drops. | The model and the widget can't be trusted to enforce payment; one company's usage must never count against another's. | `test/billing.test.ts`, `test/tenancy/` |
| A12 | Background work (queue messages, Workflow runs, tasks, events) carries the tenant envelope and re-checks membership before each write. | The user may have been removed since the work started. | tests from steps 12 to 16 |

## What the check cannot catch

The top of `scripts/check-architecture.sh` lists it in full. In short: anything spelled indirectly (an alias of `env`, a computed property, a dynamic import by variable, a re-export), the right helper called with the wrong value, and SQL that forgets a filter. Rules A10 to A12 are checked by tests instead, and row-level security catches what both miss.

## The deliberate crossing

Adding `import { Client as RawClient } from "pg";` to `src/sales.ts` (a tool module) makes the check fail with:

```text
FAIL [A1 only src/db.ts imports the database driver] src/sales.ts:2: import { Client as RawClient } from "pg"; // DELIBERATE: crosses rule A1 (undone below)
Architecture check FAILED: 1 line(s) cross a boundary in ARCHITECTURE.md.
```

The edit was undone straight after; `NOTES.md` records the run.
