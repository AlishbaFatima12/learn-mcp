# Step 11: Per-User State with Durable Objects

Live MCP URL: https://learn-mcp-step-11.alishbafatima25.workers.dev/mcp

## What this step adds

A `UserState` Durable Object (`src/user-state.ts`): one object per signed-in user in a company. It holds a draft order and a per-user write-rate counter, and four new tools use it.

- **Binding and migration** (`wrangler.jsonc`): `USER_STATE` → class `UserState`, created by migration `v1` with `new_sqlite_classes`, so each object has its own SQLite storage. The class is exported from `src/index.ts`, in the same Worker that serves `/mcp`.
- **The handler stays stateless.** `/mcp` is still `createMcpHandler`, and a fresh `McpServer` is built per request. No `McpAgent`, and no MCP session. The object holds application state behind the verified user, not a protocol session.
- **Storage:** the object's SQLite storage through the synchronous KV API (`ctx.storage.kv`). Nothing awaits between reading and writing a value, so each method runs as one uninterrupted step.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `add_to_draft` | Adds lines, changes a quantity (the new quantity replaces the old one), removes a line (quantity 0), or sets the customer and order date. Each call changes only what it is given, and the draft is kept between messages. At most 20 lines. | not read-only, destructive (replaces or removes lines), idempotent |
| `view_draft` | Shows the draft, what is still missing before submit, and when it will be cleared. | read-only |
| `clear_draft` | Deletes the draft without creating an order. | destructive, idempotent |
| `submit_draft` | Saves the draft as a real order in Neon with the same `createOrder` as `create_order` (checks the customer and products, uses catalog prices, one transaction). It clears the draft **only after** the order is saved. | not destructive (the draft becomes the order), idempotent (see below) |

- **Inputs:** Zod 4 `z.object` schemas with limits: email ≤ 200 characters, product ≤ 100 characters, quantity 0 to 10,000, ≤ 20 lines, and dates as `YYYY-MM-DD`. No `.regex()` with Unicode classes, so ChatGPT accepts the tool list.
- **Submitting twice makes one order.** A new Neon migration, `db/migrations/0012_order_draft_id.sql`, adds `orders.draft_id` with a unique index on `(org_id, draft_id)`. `createOrder` checks for an order with that draft first, under the company's advisory lock. So if the order is saved but clearing the draft fails, a retry returns the same order (`alreadySubmitted: true`) instead of a second one. The draft ID never leaves the object: the model never sees or sends it.
- **Failed submit keeps the draft.** If the customer or a product is unknown, or the database fails, the error says what to fix and that the draft is kept.
- **Per-user rate limit:** at most **20 write-tool calls per user per 60 seconds**, as a sliding window. The object keeps the times of the last calls, so the limit is exact: never 21 calls in any 60 seconds, not just "per clock minute".
  - It is checked **first** in every tool that changes something: the 3 new write tools plus `create_order`, `add_policy_document`, `update_company_settings`, `update_company_playbook`, `invite_member` and `remove_member`.
  - When the limit is exceeded, the tool returns `isError` with a clear message: what happened, that nothing was changed, how many seconds to wait and the time to retry after, that retrying sooner fails the same way, and that read-only tools still work. `structuredContent` carries `{ error: "rate_limited", limit, windowSeconds, retryAfterSeconds, retryAt }`.
  - If the object can't be reached, the tool fails closed with a "try again in a moment" error.
- **Alarm:** every change to the draft sets the object's alarm to 24 hours after that change. When the alarm fires, it deletes a draft untouched for 24 hours, or sets a new alarm for a newer draft's own deadline. If nothing is left, it deletes all the object's storage. Clearing or submitting a draft deletes its alarm.
- **What happens when no requests arrive:** an idle object is evicted from memory. It costs nothing while idle, and its storage stays. The alarm still runs on time: Cloudflare starts the object just for it. The next request starts the object again with its storage as it was.

## Tenant isolation

- **Named only from the verified IDs.** `userStateFor(env, tenant)` is the only way to reach an object. It uses the step 7 helper `tenantObjectName(tenant)` (`org:<orgId>:user:<userId>`), built from the company in the verified token and the user whose membership was re-checked in D1 for this request. No tool input names an object, a company or a user. The helper refuses parts with `:` or other separators, so one part can't pose as another company's name.
- **Same user, two companies → two objects.** A person in two companies has a separate draft and a separate rate limit in each.
- **Orders still go through Neon's tenant rules.** `submit_draft` runs `createOrder` inside `withTenantDb`, the tenant router plus `forTenant` under row-level security, so a draft becomes an order only in the caller's own company database. A draft naming another company's customer gets exactly the same error as a customer that doesn't exist.
- **Tests** (`test/drafts.test.ts` and new cases in `test/tenancy/cross-tenant.test.ts`):
  - Two users with the same user ID in different companies get different object IDs and never share a draft or a rate limit, both directly and through the tools.
  - A colleague in the same company can't see or submit someone else's draft.
  - `org_id`, `orgId`, `user_id` and `userId` added to the arguments are ignored: the draft lands in the caller's own object.
  - A draft naming company B's customer can't be submitted from company A. The error reads like "not found", and nothing reaches B's database.
  - Drafts submitted in each company become orders in that company's own database only: B's order is in the dedicated database, never the shared one.
  - A draft built over three calls (add, then add more and set the customer, then change and remove lines) is submitted to Neon. The order's `draft_id` and lines are checked in Neon, and the draft is checked gone only after the save. A failed submit keeps the draft. A retry with the draft restored returns the same order and creates no second one.
  - Rate limit: of 30 **truly simultaneous** calls to the object (`Promise.all`), exactly 20 pass. Through the tools, 25 simultaneous `add_to_draft` calls give 20 successes and 5 `rate_limited` errors. Then every write tool (`create_order` and all the admin tools included) is refused, and no order is created. Read-only tools and another user still work. A sliding-window test shows a slot frees exactly 60 seconds after the oldest call.
  - Alarm: a draft aged past 24 hours is cleared by `runDurableObjectAlarm`, and so is the object's storage. A fresher draft is kept, with the alarm reset to its own deadline. Clearing a draft removes its alarm.
  - `test/sales.test.ts` now counts twenty-four tools, nine of them write tools, and checks the new tools' annotations.

## Run, test, deploy

```bash
npm ci
cp .dev.vars.example .dev.vars    # then set BETTER_AUTH_SECRET
cp .env.example .env              # NEON_PROJECT_ID, dev-branch owner URLs, local Hyperdrive strings
npm run typecheck
npm test                          # temporary Neon branch, all tests, branch deleted (about 10 minutes; don't stop it midway)
npm run dev
```

New migration on both Neon branches of this step (done):

```bash
npm run db:migrate:all            # step-11-dev (the owner URLs in .env)
# step-11 (production): the same script with DATABASE_OWNER_URL and
# DATABASE_OWNER_URL_ENTERPRISE set, for that run only, to the owner URLs from
#   npx neon connection-string step-11 --project-id <id> --database-name neondb --role-name neondb_owner
#   npx neon connection-string step-11 --project-id <id> --database-name tenant_enterprise --role-name neondb_owner
```

Deploy: `npm run deploy` (done 5 December 2026; `/` returns 200, `/mcp` without a token returns 401). The first deploy applied the Durable Object migration `v1`.

Tests: `npm run typecheck` clean; `npm test` 126 of 126 passed in 9 files. Resources of this step only:
- D1 `learn-mcp-step-11-auth`
- KV `learn-mcp-step-11-cache`
- Neon branches `step-11` (from `step-10`) and `step-11-dev`
- Hyperdrive `learn-mcp-step-11` and `learn-mcp-step-11-enterprise`
- The `UserState` Durable Object namespace, part of the Worker `learn-mcp-step-11`

## Where to see the Durable Object in the Cloudflare dashboard

- **Workers & Pages → `learn-mcp-step-11` → Bindings:** the `USER_STATE` binding to the `UserState` class.
- **Storage & databases → Durable Objects:** the namespace `learn-mcp-step-11_UserState`. It lists the objects created so far (one per user who has used a draft or a write tool) and their storage. Object names are hashed IDs: the name `org:<orgId>:user:<userId>` is never stored in clear.
- **Workers & Pages → `learn-mcp-step-11` → Observability / Logs:** the requests, including the alarm runs.

## Live test (to do)

Typed by me in each client, connected to the live URL above (screenshots `claude.png`, `chatgpt.png`):

| Client | Prompt | What showed |
| --- | --- | --- |
| Claude | "Start a draft order for customer orders@karachifoods.pk: 2 × Basmati Rice 5kg." / "Add 3 × Black Tea 950g to my draft." / "Change Basmati Rice 5kg to 5 and show me my draft." | "Add to my draft order" on each message. The first reply gave the clean-up time (8:18 pm the next day, Karachi time, 24 hours after the change). Final draft: Basmati Rice 5kg × 5, Black Tea 950g × 3. |
| Claude | "Looks right — submit my draft." / "Show my draft again." | Order **SO-1154** for Karachi Foods, with catalog prices: 13,000 + 5,100 = **18,100** before tax. "The draft has been cleared." Then `view_draft`: the draft is empty. |
| Claude | "Call add_to_draft 25 times in parallel, …" | "5 failed": calls 1–20 succeeded and calls 21–25 got the server's error word for word: "Rate limit reached: you can make at most 20 changes … per 60 seconds … Nothing was changed by this call. Try again in 42 second(s) …". Claude didn't retry. |
| ChatGPT | "Start a draft order for customer orders@karachifoods.pk: 2 × Basmati Rice 5kg." / "Add 3 × Black Tea 950g to my draft." / "Change Basmati Rice 5kg to 5 and show me my draft." | `add_to_draft` over three messages. The first reply also showed Black Tea 950g × 20 left from my Claude test: the draft belongs to me in my company, not to one app, so both clients reach the same object. Final draft: Basmati Rice 5kg × 5, Black Tea 950g × 3. |
| ChatGPT | "Looks right — submit my draft." | "Order successfully submitted": order **SO-1155**, Karachi Foods, 5 December 2026, catalog prices. |
| ChatGPT | "Call add_to_draft 25 times in parallel, …" | ChatGPT's own Code Mode stopped first ("Code Mode exceeded the maximum number of tool calls"), so it couldn't quote each call's result. The draft ended at quantity 20, which fits 20 calls passing and the rest refused, but ChatGPT didn't show the server's message. The limit itself is shown in Claude (above) and proven by the tests. |

## Skipped or done by hand

- Bought by hand: **Cloudflare Workers Paid** ($5/month), with a budget alert. The free plan allows only 10 Hyperdrive configs, and this step needed two more. Durable Objects with SQLite storage also work on the free plan, so this step's own feature didn't need it.
- Done outside the code: migration 0012 on Neon branches `step-11` and `step-11-dev`, both tenant databases on each.
- Skipped: a second ChatGPT rate-limit run. In ChatGPT, the 25 parallel calls hit ChatGPT's own Code Mode tool-call cap, so `chatgpt.png` shows the draft and submitted order (SO-1155) but not the "Rate limit reached" text. `claude.png` shows that text.
- After deploying, I clicked **Refresh tools** for the step 11 app in ChatGPT's plugin settings, then started a new chat with the app chip, because ChatGPT keeps its own copy of the tool list (lesson from step 10).

## Project defence

- Not a milestone step (milestones are steps 4, 8, 10, 15, 18 and 21).

## Reflection

- **What I learned:** A Durable Object gives each user one consistent place for small state, so a draft can survive between messages and a rate limit can be exact. The object must be named from the verified company and user, never from tool input, and the MCP handler itself stays stateless. I also saw why a submit should be idempotent: the draft ID stored with the order means a retry can't make a second order.
- **What was hard, and how I got past it:** Proving the rate limit live. Claude ran the 25 parallel calls and showed exactly 20 succeed and 5 refused with the server's message. ChatGPT hit its own tool-call cap first, so I relied on Claude and the unit test with truly simultaneous calls for the proof. I also learned that the draft is per user, not per app: a draft started in Claude showed up in ChatGPT.
- **What I will learn next on my own:** How Durable Objects behave under heavy load (one object handles one user's requests in turn), and when Cloudflare's built-in rate-limiting binding would be enough instead.
