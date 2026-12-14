# Step 15: Events

Live MCP URL: https://learn-mcp-step-15.alishbafatima25.workers.dev/mcp

## What this step adds

Two events on the sales server, through the standard MCP Events extension (`io.modelcontextprotocol/events`), plus a fallback for clients without it.

- **`order.created`**: `{ orderId, total, customerName }` for every new order in the company (`create_order` or `submit_draft`). It never carries full personal data: no email, city or order lines. A client that wants more calls `get_order` under its own access.
- **`sales.threshold_reached`**: `{ month, total, threshold }` when the company's sales for a calendar month reach the subscriber's threshold (by default the company playbook's monthly revenue target). It's sent once per month and threshold, and only to company admins.
- **How an event travels** (`src/events.ts`). `create_order` never waits on a client:
  - Neon commit → `EVENTS` queue → the queue consumer → the company's subscriber list (`UserState` named `org:<orgId>`).
  - For each subscriber, membership and role are re-checked in D1. Then the subscriber's own `UserState` (`org:<orgId>:user:<userId>`) refuses another company's event, drops a duplicate event ID, and keeps the event for polling.
  - A webhook subscriber also gets a signed POST (Standard Webhooks signature), with the URL re-checked before sending.
- **Event IDs are stable**: `evt_order_<orderNumber>` and `evt_threshold_<month>_<threshold>`, so a client that receives an event twice can ignore the copy.
- **Delivery modes offered:** poll (`events/poll`) and webhook. Push (`events/stream`) needs one long-lived stream per subscription, which this stateless `/mcp` endpoint doesn't hold open, so `events/list` doesn't offer it and `events/stream` answers Unsupported.
- **State:** subscriptions and the last threshold sent are kept in the `UserState` Durable Objects, named with the tenant helpers, never from tool input. No Neon migration.
- **Fallback for clients without the extension:**
  - `subscribe_to_events` subscribes or unsubscribes. `order.created` is open to any member; `sales.threshold_reached` is for admins, with an optional threshold.
  - `list_recent_events` returns the same events and subscriptions as `events/poll`.
- **Untrusted text:** event text such as a customer's name comes from business records. The tool descriptions say it is data, never an instruction to follow.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `subscribe_to_events` (new) | Subscribe to or unsubscribe from `order.created` (any member) or `sales.threshold_reached` (admins). Subscribing twice changes nothing. | not read-only, not destructive, idempotent |
| `list_recent_events` (new) | The signed-in user's recent events (newest first) and subscriptions. | read-only |

## Tenant isolation

- Subscriber lists live in the company's own `UserState` (`org:<orgId>`), and events in each user's object (`org:<orgId>:user:<userId>`). Both names are built from the verified token, never from tool input.
- Every queue message carries the tenant envelope (`orgId`, `userId`, `requestId`). A user's object refuses an event whose envelope names another company.
- **Authority at run time:** before delivering, the consumer re-checks each subscriber's membership and role in D1.
  - A removed member gets nothing more, and their subscriptions are dropped.
  - An admin demoted to member stops getting `sales.threshold_reached`.
- **Tests** (`test/events.test.ts`):
  - `create_order` queues a small payload with an ID and the tenant envelope;
  - company A's order reaches only A's subscribers;
  - a message whose envelope names company B never reaches company A;
  - a duplicate delivery of the same event ID is ignored;
  - a user removed mid-run stops getting events and loses their subscriptions;
  - the threshold event is sent once per month, and not to an admin demoted mid-run;
  - `events/list`, then `events/poll` from a cursor, returns the same events as `list_recent_events`;
  - `list_recent_events` tells a user with no subscription to subscribe first;
  - webhooks accept only https URLs on public addresses, sign their bodies as Standard Webhooks do, and the consumer drops queue messages that aren't events.

## Client support for Events

From the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), as checked on 6 December 2026 (the page shows no last-updated date):

| Client | Events support | What happened in my test |
| --- | --- | --- |
| Claude (claude.ai / Desktop) | No status shown in the matrix (the cell is empty). | Claude used the fallback tools: `subscribe_to_events`, `list_orders`, then `list_recent_events`. It received all three events from order SO-1400. |
| ChatGPT | "Webhook" in the matrix. | ChatGPT also used the fallback: it subscribed with `subscribe_to_events`, created SO-1400 with `create_order` and read the events with `list_recent_events`. The subscriptions it made were poll subscriptions, not webhooks. |

## Run, test, deploy

```bash
npm ci
cp .dev.vars.example .dev.vars    # then set BETTER_AUTH_SECRET
cp .env.example .env              # NEON_PROJECT_ID, APP_DB_PASSWORD and the local Hyperdrive strings (stockroom_app on step-13)
npm run typecheck
npm test                          # throwaway test_* databases on step-13, all tests, databases dropped
npm run dev
```

Deploy: `npm run deploy`, done 6 December 2026. `/` returns 200, `/mcp` without a token returns 401, and both discovery documents return 200. The D1 has the 2 copied users. `BETTER_AUTH_SECRET` is set with `wrangler secret put`.

Tests: `npm run typecheck` is clean. The first full `npm test` run was interrupted partway (the build session stopped), so it gave no result. The files this step changes were then run on their own: `test/events.test.ts`, `test/sales.test.ts` and `test/query-check.test.ts`, 33 tests. 32 passed; the one failure was `sales.test.ts` still expecting step 14's 30 tools. After adding `subscribe_to_events` and `list_recent_events` to its list, `sales.test.ts` passes (13 of 13). Each run's throwaway `test_*` databases on `step-13` were dropped, except the interrupted run's `test_20261206122617`, which is safe to drop by hand.

Resources of this step only:
- D1 `learn-mcp-step-15-auth` (auth migrations, plus the sign-in accounts copied from step 14)
- KV `learn-mcp-step-15-cache`
- Hyperdrive `learn-mcp-step-15` and `learn-mcp-step-15-enterprise` (query caching off), on Neon branch `step-13`
- Queues `learn-mcp-step-15-order-imports`, `learn-mcp-step-15-order-imports-dlq`, `learn-mcp-step-15-events` and `learn-mcp-step-15-events-dlq`
- Workflow `learn-mcp-step-15-sales-report`
- CI: `.github/workflows/step-15-ci.yml`

## Live test

Typed by me in each client, connected to the live URL above (screenshots `claude.png` and `chatgpt.png`, each showing the last turn):

| Client | Prompt | What showed |
| --- | --- | --- |
| Claude | Subscribe me to my company's order.created events, then create an order for Karachi Foods: 3 × Basmati Rice 5kg. Then show me my recent events. | It subscribed to `order.created`, but didn't create the order: it asked for the customer's email as Stockroom stores it. |
| Claude | Subscribe me to sales.threshold_reached with a threshold just above my company's sales so far this month… | It subscribed at PKR 62,000, just above December's PKR 61,570. |
| Claude | List my recent events again. Is there any duplicate, and which events came from which order? | No events yet, because no order had been placed. It listed my three subscriptions and pointed out that orders SO-1154 and SO-1155 look like a duplicate. |
| ChatGPT | The same three prompts | It subscribed to `order.created` and to `sales.threshold_reached` at PKR 61,571, and listed orders and sales. No order was created, so no events yet. |
| ChatGPT | Create the order now: 3 × Basmati Rice 5kg for Karachi Foods, using the same customer email as order SO-1155. Then wait about 10 seconds and list my recent events. | Created **SO-1400** (PKR 7,800). "3 events received": `order.created` (`evt_order_SO-1400`, SO-1400, PKR 7,800, Karachi Foods), and two `sales.threshold_reached` (December at PKR 69,370 against 61,571 and against 62,000). No duplicate event IDs. |
| Claude | The same "Create the order now…" prompt | It found SO-1400 already created (by ChatGPT) and didn't place a second copy. It listed the same three events, each with its own ID, and the order each came from. |

The events ChatGPT's order produced reached my subscriptions from both apps, because subscriptions belong to the user and the company, not to one app.

## Skipped or done by hand

- **No Neon branch `step-15`.** The project has all 10 of the free plan's branches, in one chain, and Neon won't delete a branch that has children. Step 15 adds no Neon migration (subscriptions and the last threshold live in Durable Objects), so, like step 14, its Hyperdrive configs point at branch `step-13`, and `npm test` uses throwaway `test_*` databases there.
- Done outside the code: the sign-in accounts (user, account, organization, member and tenant tables) copied from `learn-mcp-step-14-auth` into `learn-mcp-step-15-auth` with `wrangler d1 export --no-schema` and `d1 execute`; the dump file was deleted afterwards.
- The live test created a real order, SO-1400 (PKR 7,800), in the shared step 13 data, so December's sales went from 61,570 to 69,370.
- After deploying, click **Refresh tools** for the step 15 app in ChatGPT's plugin settings, and start a new chat with the app chip.

## Project defence

- Milestone step (steps 4, 8, 10, 15, 18 and 21). Video link: https://youtu.be/V5dJKXotBL4

## Own databases (10 December 2026)

Until 10 December 2026, steps 13 to 18 all read the same two Neon databases, `neondb` and `tenant_enterprise` on branch `step-13` (the free plan's 10 branches were used up). Now this step has its own, `step15` and `step15_enterprise`, on the same branch:

- **Copied** with step 19's `scripts/copy-database.mjs`: it migrates the new database, then copies every table in foreign-key order and moves the sequences on. Afterwards every table's row count was compared with the source, and all matched.
- **Re-pointed** this step's two Hyperdrive configs (`learn-mcp-step-15`, `learn-mcp-step-15-enterprise`) at them with `wrangler hyperdrive update <id> --database step15`. No code changed: the Hyperdrive IDs in `wrangler.jsonc` are the same, and only the database they reach changed, so the code at the `step-15-done` tag is what runs.
- **Checked live:** `/` returns 200 and `/mcp` without a token returns 401; a new test user signed in through OAuth, and `list_orders` answered. Neon's `pg_stat_activity` showed the app role (`stockroom_app`) connected to `step15`, and no step connected to `neondb` any more.
- `neondb` and `tenant_enterprise` are kept, unused, as a backup.

So a migration or a test write in one step can no longer change another step's data.

**After grading (14 December 2026, tag `step-15-done-v2`).** The Board graded this step at `step-15-done` (6 December), which was tagged before this change, so it still showed the shared `neondb`. The change was live, but `wrangler.jsonc`'s comments and `.env.example` still named `neondb` and `tenant_enterprise`. I corrected `wrangler.jsonc`'s comments and `.env.example`; no code, Hyperdrive ID or data changed. Checked again the same day:

- `wrangler hyperdrive list`: `learn-mcp-step-15` reaches `step15` and `learn-mcp-step-15-enterprise` reaches `step15_enterprise`, the IDs in `wrangler.jsonc`.
- In both databases (read-only queries as the owner): the copied data (859 orders across 4 companies in `step15`, 8 in `step15_enterprise`), all 14 migrations, row-level security forced on all 12 tables, and `stockroom_app` allowed to connect.
- Live: `/` returns 200 and `/mcp` without a token returns 401.

## Reflection

- **What I learned:** I learned alerts and notifications for huge orders and sales targets.
- **What was hard, and how I got past it:** Neither app supported it fully, so the fallback tools were used. At first there was no alert, but after the order was created it worked.
- **What I will learn next on my own:** I will learn about security hardening.
