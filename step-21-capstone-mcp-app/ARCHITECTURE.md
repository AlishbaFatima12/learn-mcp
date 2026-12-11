# Architecture: the boundaries every change stays inside

Stockroom Inventory (step 21). Coding agents write most of this server's changes, and nobody reads every line, so the shape of the server is governed here, by a few boundaries, and `scripts/check-architecture.sh` fails any change that crosses one that a search can see. CI runs the check on every push (`.github/workflows/step-21-ci.yml`, job `checks`). The diagram of how the pieces connect is in NOTES.md.

**Changing a rule:** a rule and the code it governs never change in the same commit. Propose the rule change on its own (this file and the script together), get it reviewed, merge it, then change the code.

## The modules

| Module | Owns | Others may |
| --- | --- | --- |
| `src/index.ts` | The Worker's entry: routes, the `/mcp` sign-in check, the tenant context per request, the events queue consumer, the Workflow and Durable Object exports | — |
| `src/tenant.ts` | **The tenant module.** Who is calling, for which company, with what role (`manager` or `staff`, mapped from Better Auth's owner/admin/member) and tier, from the verified token and D1, once per request; `tenantObjectName()` for Durable Object names, `tenantEnvelope()` for background work | call its helpers |
| `src/db.ts` | **The tenant router and the only database door.** The Postgres driver, the Hyperdrive bindings, `forTenant()` / `withTenantDb()`: one transaction per call with the company set by `set_config('app.tenant_id', $1, true)` | call `withTenantDb()` and use the `Client` it hands them (type-only import of `pg`) |
| `src/inventory.ts` | Products, stock movements, suppliers, purchase orders, the reorder suggestions and the KPI queries (all SQL against the `Client` it is given) | call its functions inside `withTenantDb()` |
| `src/po-workflow.ts` | **The purchase-order Workflow** (`PurchaseOrderWorkflow`, binding `PO_APPROVAL`): approval (automatic under the threshold, else a manager), expiry, sending, the delivery wait and overdue reminders; the only code that starts, signals or stops a run | call `startPoRun()`, `sendApproval()`, `sendDelivery()`, `stopRun()` |
| `src/events.ts` | **Events**: the four event types, `publishEvent()` (the only sender to the `EVENTS` queue), the consumer that re-checks each envelope and recipient, webhooks, and the `events/*` handlers | call `publishEvent()` |
| `src/user-state.ts` | The `UserState` Durable Object: per-user subscriptions and alert inbox, per-company subscriber list and audit log | reach it only by `tenantObjectName()` |
| `src/security.ts` | The tool gate (`hardenTools`: policy, role, rate limit, fencing, redaction, audit) and the only console writer (`logInfo` / `logError`, which redact) | call `logInfo` / `logError` |
| `src/confirm.ts` | Sealed confirmations (elicitation and the two-call fallback), `CONFIRM_STATE_KEY` | call `confirmGate` |
| `src/skills.ts`, `src/playbook.ts`, `src/skills/` | Skills over MCP: the shared `weekly-reorder-review` skill and each company's `company-playbook`, plus the `load_skill` / `get_company_playbook` fallbacks | — |
| `src/settings.ts`, `src/company.ts` | Per-company settings (currency, approval threshold), members, invitations | call their functions |
| `src/auth.ts`, `src/auth-config.ts`, `src/pages.ts`, `src/cimd-fetch.ts` | Better Auth, OAuth, the sign-in and consent pages, `BETTER_AUTH_SECRET` | — |
| `src/observability.ts` | Custom trace spans (`withSpan`) | wrap a call in `withSpan` |
| `src/server.ts`, `src/widgets.ts` | The 26 tools and the 4 widget resources | — |
| `widgets/` | The React widgets (stock table, reorder form, purchase-order card, dashboard), built into `src/widgets.generated.ts` | nothing from `src/` |

## The rules

"Checked" says how: **search** means `scripts/check-architecture.sh` fails the build; **test** means a test in `test/` fails.

| ID | Rule | Why | Checked |
| --- | --- | --- | --- |
| A1 | Only `src/db.ts` imports the database driver. Others may `import type { Client } from "pg"`. | A module that opens its own connection skips the tenant setting. | search |
| A2 | Only `src/db.ts` opens or ends a transaction or sets the tenant (`set_config`, `app.tenant_id`). Lines with `ROLLBACK TO SAVEPOINT` or a SQL `CASE WHEN … END` are skipped. | One place sets the company, per transaction, so a pooled connection never carries one company into another's request. | search |
| A3 | Only `src/db.ts` reaches a Hyperdrive binding. | The router picks the shared or the dedicated database from the tenant registry; a tool that picks its own could read the wrong tier. | search |
| A4 | No code uses a KV namespace. | Settings are read from Neon under row-level security on each call; with no cache there is no shared cache to leak through. | search |
| A5 | Every Durable Object is reached with a name from `tenantObjectName()` on the same line. | A name from tool input could open another user's subscriptions or another company's audit log. | search |
| A6 | `BETTER_AUTH_SECRET` is read only in `src/auth.ts`, `CONFIRM_STATE_KEY` only in `src/confirm.ts`, and no other secret-shaped `env` value is read in `src/`. | Fewer places that can leak a secret. | search |
| A7 | No tool input schema has a company or user ID field. | The company and user come only from the verified token. | search; `tenancy/cross-tenant.test.ts` checks every schema |
| A8 | Only `src/security.ts` writes to the console. | `logInfo` / `logError` redact and write one JSON object per line. | search |
| A9 | `widgets/` never imports from `src/`; `src/` never imports from `test/` or `scripts/`. | Widgets ship to the browser; test and owner scripts must never ship in the Worker. | search |
| A10 | Every tool has an entry in `TOOL_POLICY` and goes through `hardenTools`. | One gate for role, rate limit, fencing, redaction, audit, logs and spans. | the server refuses to start; `hardening.test.ts` |
| A11 | Every business table has row-level security forced on `org_id`, and the Worker's role has no `BYPASSRLS`, no DELETE and no TRUNCATE. | The second wall, if a query forgets a filter. | `security.test.ts`, `tenancy/` |
| A12 | Background work carries the tenant envelope and re-checks membership and role before each consequential action. | The person may have been removed or demoted since the work started. | `po-workflow.test.ts`, `events.test.ts` |
| A13 | No widget sets raw HTML. | Supplier names and notes are written by outsiders. | search |
| A14 | Widgets reach the server only through the host (`callServerTool`), never by fetching. | The host sends the user's own token, so the server resolves the company again. | search |
| A15 | Only `src/po-workflow.ts` starts, signals or stops a `PO_APPROVAL` run. | Every run then carries the envelope `startPoRun()` builds from the verified context, and its id `po-<orgId>-<poNumber>`. | search |
| A16 | Only `src/events.ts` sends to the `EVENTS` queue. | `publishEvent()` adds the envelope; the consumer re-checks it. | search |

## What the check cannot catch

The top of `scripts/check-architecture.sh` lists it in full: anything spelled indirectly (an alias of `env`, a computed property, a dynamic import by variable, a re-export), the right helper called with the wrong value, and SQL that forgets a filter. Rules A10 to A12 are checked by tests instead, and row-level security catches what both miss.

## The deliberate crossing

On 10 Dec 2026, adding `import { Client as RawClient } from "pg";` to `src/inventory.ts` made the check fail with:

```text
FAIL [A1 only src/db.ts imports the database driver] src/inventory.ts:2: import { Client as RawClient } from "pg"; // DELIBERATE: crosses rule A1 (undone below)
Architecture check FAILED: 1 line(s) cross a boundary in ARCHITECTURE.md.
```

The edit was undone straight after, and the check passed again (18 searches, 0 lines).
