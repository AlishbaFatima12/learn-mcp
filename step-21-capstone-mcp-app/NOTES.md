# Step 21: Capstone, Stockroom Inventory for A&U EnergyDynamics

Live MCP URL: https://learn-mcp-step-21.alishbafatima25.workers.dev/mcp

Staging (release candidates and the live cross-tenant check): https://learn-mcp-step-21-staging.alishbafatima25.workers.dev/mcp

**The product.** Stockroom Inventory is an inventory and purchasing app that staff run by asking Claude or ChatGPT. The right screen appears in the chat. The first client is **A&U EnergyDynamics**, a solar-equipment store in Pakistan run by my husband. It sells about 43 products: panels, inverters, batteries and breakers, plus the cables and mounting that go with them. CLIENT.md has the client side: discovery, proposal, price, demo feedback and acceptance tests.

**What the client needs it for.** When he checked the app, he named four areas: order fulfilment, inventory monitoring, order status and finance management. Each maps to a part of the app:

| What he needs | What does it |
| --- | --- |
| Inventory monitoring | The **stock table**, the `stock.low` alert and the reorder form |
| Order fulfilment and order status | **Purchase orders** that run from raised to approved to sent to received, with the **purchase-order card** and overdue reminders |
| Finance management | The **KPI dashboard**: stock value at cost and at sale price, this month's sales and gross margin, open order value and goods received |

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Claude: claude.ai / Desktop]
    G[ChatGPT: custom MCP server]
  end
  C -- "OAuth 2.1 + PKCE, Bearer token" --> W
  G -- "OAuth 2.1 + PKCE, Bearer token" --> W
  subgraph W[Cloudflare Worker learn-mcp-step-21]
    A["/api/auth, /login, /consent<br/>Better Auth + organization plugin"]
    M["/mcp: createMcpHandler<br/>tenant context per request"]
    H["hardenTools: role, rate limit,<br/>fencing, redaction, audit, spans"]
    T["26 tools + 4 widgets (MCP Apps)<br/>+ skills/* + events/*"]
    CF["confirmGate: elicitation or<br/>sealed confirmation_token"]
    R["tenant router: forTenant()"]
    M --> H --> T
    T --> CF
    T --> R
  end
  A --> D1[(D1: users, companies,<br/>members, roles, tenant tier)]
  M -- "membership and role, every request" --> D1
  R -- "Hyperdrive, caching off,<br/>role stockroom_app (no BYPASSRLS)" --> N1[("Neon step21 (shared)<br/>RLS forced on 8 tables")]
  R -- "HYPERDRIVE_ENTERPRISE" --> N2[("Neon step21_enterprise<br/>(dedicated company)")]
  T -- "create_purchase_order" --> WF["Workflow PO_APPROVAL<br/>po-orgId-poNumber"]
  WF -- "re-checks approver in D1" --> D1
  WF --> R
  T -- "publishEvent (tenant envelope)" --> Q[[Queue: events + DLQ]]
  WF -- "po.approved, po.delivery_overdue" --> Q
  Q --> DO["Durable Objects UserState<br/>org:orgId:user:userId (subscriptions, inbox)<br/>org:orgId (subscribers, audit log)"]
  DO -- "events/poll, list_recent_events, webhooks" --> C
  W -. "logs + traces" .-> O[Workers Observability]
```

**Screens chosen from intent.** The four widgets are:

- `ui://stockroom-inventory/stock-table.html`, opened by `list_stock`;
- `reorder-form.html`, opened by `open_reorder_form`;
- `po-card.html`, opened by `create_purchase_order` and `get_purchase_order`;
- `dashboard.html`, opened by `show_inventory_dashboard`.

The tool descriptions tell the model which question opens which screen. The eval set checks those choices.

**Data, in 3NF** (`db/migrations/0001_inventory_schema.sql`):

- the eight tables: `categories`, `suppliers`, `products`, `purchase_orders`, `purchase_order_lines`, `stock_movements`, `company_settings` and `company_playbook`;
- `org_id` is part of every key and every foreign key;
- **stock on hand is never stored**: it is the sum of the movements, so it can't drift from its history;
- the database refuses a movement whose sign doesn't match its kind, and a receipt without an order.

`0002` creates the connector role `stockroom_app`. It has column-level UPDATE, no DELETE and no TRUNCATE, and row-level security is forced on every table.

**Roles.** `manager` comes from Better Auth's owner or admin, and `staff` from member.

- **Staff** check stock, record sales, returns and write-offs, raise purchase orders and confirm deliveries.
- **Managers** also approve, reject and cancel orders, correct stock counts, set reorder levels, edit suppliers, settings and the playbook, and manage members.

## Extras chosen, and why

| Extra | The need it meets | Why something simpler isn't enough | What it costs to run | Fallback |
| --- | --- | --- | --- | --- |
| **Workflows**: purchase-order approval and delivery wait (`src/po-workflow.ts`) | A&U's money goes out on purchase orders. An order must wait for the owner's approval, then wait days for the supplier, and someone must be reminded when a delivery is late. This is the "order status" and "order fulfilment" the client asked about. | A tool call can't wait 7 days for a manager or 4 days for a truck. A queue message has no ordered steps, no waits and no status to check. A cron job would have to rebuild each order's state. A Workflow gives one durable run per order (`po-<orgId>-<poNumber>`) with `waitForEvent`, per-step retries and a status. | Included in the Workers Paid plan at this size: a few runs a week, each about 6 to 10 steps (the plan includes 500,000 steps a month). In practice **$0 extra**. | None needed: it runs on the server, and every client sees its results through the normal tools. |
| **Events** (`stock.low`, `po.approved`, `delivery.received`, `po.delivery_overdue`) | "Inventory monitoring" means being told, not checking. Staff want to hear when a panel runs low; the owner wants to hear when an order is approved, arrives or is late. | Polling `list_stock` only works if someone remembers to ask. The model can't watch the database between messages. Events are pushed by the server when the change happens, kept per user and company, and managers-only for overdue orders. | Queue operations and Durable Object requests: a few hundred a month, inside the plan's included amounts. **$0 extra.** | Clients without the Events extension (ChatGPT, and Claude today) use `subscribe_to_events` and `list_recent_events`, which return the same events. Webhooks (Standard Webhooks signatures) suit other systems. |
| **Skills** (`weekly-reorder-review` shared, `company-playbook` per company) | Reordering follows the owner's own rules, such as "order panels by the full pallet" and "the owner approves orders over PKR 250,000". Staff and the model should apply them the same way every week. | A long tool description can't hold one company's rules without showing them to every company. Prompts aren't per company and are rarely used. A skill is fetched only when needed, the playbook is served only to its own company (`cacheScope: "private"`), and the manager edits it without a deploy. | Two small Markdown files plus one Neon row per company. **$0.** | `load_skill` and `get_company_playbook` serve the same text as tools. The cross-tenant suite checks they match `skills/get`. |
| **Enterprise tier** (a dedicated Neon database behind the tenant router) | A&U itself runs on the shared tier. The tier is there for the product's next customers: a bigger distributor (the sample "Indus Industrial" wholesaler) that requires its data in its own database. | Row-level security in a shared database is enough for small stores, but an enterprise buyer's security review asks for physical separation. The router (`tenantDatabase`) sends that one company to its own database, and no tool knows which tier it uses. | One more Neon database and Hyperdrive config. Neon bills compute hours, and an idle database scales to zero, so it costs **about $1 to $3 a month** when used lightly. The enterprise price below covers it. | Not a client feature. If the dedicated database's binding is missing, the router fails closed (tested); it never falls back to the shared database. |

**Extras left out, one line each:**

- **Resources and prompts:** the catalogue and supplier data are live tool results, and the weekly review is a skill.
- **Company sign-in (SSO):** A&U signs in with email and password. Nobody asked for an identity provider.
- **Search by meaning:** A&U has no documents to search; stock questions are answered exactly by SQL.
- **Workers KV cache:** settings are one small row read under row-level security. A cache would add staleness and a place to leak (rule A4 forbids it).
- **Per-user drafts in Durable Objects:** a purchase order is raised in one step from the reorder form, so there is nothing to keep between messages. Durable Objects are used only for the events inbox and the audit log.
- **Background import with Queues:** 43 products are seeded once. A CSV import is for a later phase (CLIENT.md, out of scope). The queue here carries events only.
- **Tasks:** no job runs long enough for a client to track. The longest is a single tool call.
- **Self-serve plans and billing:** A&U is one client, invoiced monthly.
- **Directory listing:** a private app for one store, not listed publicly.

## Tenant isolation

There are three companies in production:

- **A&U EnergyDynamics** (shared database `step21`): 43 sample products, 5 suppliers, PO-1001 to PO-1004;
- **Lahore Distributors**, a sample hardware store and the second company that shows isolation (shared database): 4 products;
- **Indus Industrial**, a sample enterprise wholesaler (dedicated database `step21_enterprise`): 3 products.

The proof:

- `test/tenancy/cross-tenant.test.ts` runs one shared and one dedicated company against each other. It covers tools, guessed numbers and URIs, injected `org_id` arguments, a forged-company token, WHERE removed, misrouting and a missing binding, Durable Objects, events, Workflow runs, roles, invitations, skills and screens.
- `test/security.test.ts` checks the database role and the data matrix.
- `npm run check:live -- staging` makes two new users through the real OAuth flow and checks that B sees nothing of A. It passed **18/18 on 10 December 2026** on staging.

The most important decision: **the company comes only from the verified token**. No tool takes a company ID, and another company's record is answered exactly like a missing one. Row-level security is the second wall, in case a query forgets its filter.

## Evaluation

`evals/tool-choice.json` holds 25 prompts written as a stockroom worker or a manager would type them. Each names the expected tool, its arguments and, where there is one, the expected screen. The run has two parts:

- **Choice:** the Claude API picks a tool from this server's tool list, for all 25 prompts.
- **Connector:** the read-only prompts run through the Claude API's MCP connector against the live server, as a test user.

`npm run evals:check` (in CI) confirms the set still fits the tools without calling a model.

| Run | Date | Choice | Connector |
| --- | --- | --- | --- |
| `npm run check:live -- staging --evals` (model `claude-opus-5-5`) | 11 Dec 2026 | 24/25 | 13/14 |

The one miss in both parts is `reorder-form`: the model called `load_skill` first instead of the reorder form tool. Through the connector it then went on to answer correctly ("ok"). The full table is in `evals/results-auto.md`.

**Manual pass in Claude (14 December 2026, after grading):** 8 of the 25 prompts, typed by hand on production as a manager of A&U EnergyDynamics, chosen to cover every widget and the main write actions. 5 passed (stock table, a sale, a stock count that asked to confirm first, the dashboard, the playbook). `reorder-form` missed again, as in the automated run: the right data but no reorder form widget. Two were reasonable refusals rather than passes: asked to raise a PO for 20 panels, Claude first asked how many, because the playbook says full pallets only; and PO-1005 was already approved and sent, so it showed the PO instead of approving it. ChatGPT and the other 17 prompts are not run yet. Results: `evals/results-manual.md`. Because this pass ran in the client's own company, I cleaned up after it: the 4-panel test sale was reversed with a return whose note says so (the history keeps both lines), and the company currency, found set to USD while every price is in rupees, was set back to PKR.

**Client acceptance on Stockroom Inventory (14 December 2026, after grading):** the owner ran his five tests on this app with his own manager account, and a staff account for the shop-boy test. all 5 passed (the order test asked how many first, because of his full-pallet rule, and he approved PO-1007 himself); he accepted it for his business ("Yes, I am going to use it for my brand"); see `CLIENT.md`, section 5.

**Live cross-tenant check on production** (`npm run check:live -- production`, 11 Dec 2026): passed all 18 checks, with two new test users in two new companies. Company B saw none of company A's products, purchase orders, dashboard numbers, members or alerts. A sale B made naming A's SKU was refused, and A's stock stayed at 86. Company A's seeded rows were deleted at the end. The two test users stay in D1 and own nothing.

**By hand, in each client** (TEST-PLAN.md has the full plan; screenshots `claude.png` and `chatgpt.png`):

| Client | Prompt | What happened |
| --- | --- | --- |
| Claude | "Which company is this chat using?", "What's in stock right now?", "What should we reorder this week?" (11 Dec 2026, signed in to A&U EnergyDynamics as manager) | `list_my_companies`: A&U EnergyDynamics, manager (Lahore Distributors listed but not current). `list_stock`: the stock table, 43 products, 6 low, then a short list of the six low items. For the reorder question Claude listed the purchase orders and opened `show_inventory_dashboard` (stock value PKR 18,644,630, 43 products, 6 low, 0 out, value by category, "Needs attention" table) instead of the reorder form. That's the same miss as the eval's `reorder-form` case. **Fixed the same day** (the reorder form tool now claims every what-to-reorder question; the weekly-review skill only runs when asked for by name). Retested in a new chat: the reorder form opened. Details under Findings in TEST-PLAN.md. |
| ChatGPT | The same three, then "Where is PO-1003? Has it arrived?" and "How is the stockroom doing this month?" | The company table (A&U current, manager in both). The stock table (43 products, 6 low). **The reorder form** (5 products not yet on order, grouped by supplier, e.g. Electro Protect Traders: DC surge protector, 4 on hand, order 30, PKR 72,000). The PO-1003 card (Sunrise Solar Distributors, sent, PKR 1,653,800, delivery expected 2026-12-12, not yet received). The dashboard with the same numbers as Claude's. |

The catalogue is sample data in A&U's product range, not the store's real stock (see "Sample data" below).

## Tests

**Full suite, 10 Dec 2026 (15:08 UTC), run once on Neon branch step-13: 11 test files, 163/163 passed in 1,100 s.**

`npm test` runs in the Workers runtime on throwaway Neon databases. The suites:

- `inventory`: 25 tests;
- `po-workflow`: 11;
- `events`: 14;
- `tenancy/cross-tenant`: 30;
- `security`, `hardening`, `auth`, `oauth-flow`, `observability`, `tenancy/helpers` and `tools-contract`.

Full-suite result: 163/163 passed (above). CI runs the suite again on every push.

**Logs and traces** (OBSERVABILITY.md):

- every tool call writes one `tool_call` log line (company, user and client IDs, outcome, error type, duration; never arguments or personal data) and an `mcp.tool <name>` span;
- the spans `neon.transaction`, `neon.connect`, `queue.send events`, `queue.consume` and `workflow.create po-approval` follow the work;
- each company's audit log is kept in its own Durable Object.

## Setup for a new client

1. **Sign-in accounts.** The new client signs up at `/login` from Claude or ChatGPT, which makes their company. Or a manager uses `invite_member` to add staff to an existing company. Roles: owner or admin become manager, member becomes staff.
2. **Company ID.** Find it with `npx wrangler d1 execute DB --remote --env production --command "SELECT id, name FROM organization"`.
3. **Starting catalogue.** Seed it with `npm run db:seed -- --env production --org <id> --profile solar`, or add products and suppliers by hand through the tools (`save_supplier`; products come from the seed or a later import).
4. **Settings.** In the chat, a manager sets the currency and approval threshold (`update_company_settings`) and the playbook (`update_company_playbook`).
5. **Enterprise customer.** Create a database, run `npm run db:migrate:env -- production`, add a Hyperdrive config and its binding, insert the `tenant` row (`tier = 'dedicated'`), then seed with `--database enterprise`.
6. **Releases.** Push to `main`. CI tests the change, deploys staging, runs the live check, then waits for approval before production (RELEASE.md).

## Limits and fallbacks

- **Gross margin uses today's prices.** A sale movement stores the quantity, not the price, so margin is (sale price minus cost) at current prices. A price change mid-month shifts this month's figures. The fix, a price column on movements, is listed for phase 2.
- **Seeded orders have no Workflow run.** PO-1001 to PO-1004 were loaded by the seed. They show and can be received or cancelled, but they get no reminders. Every order raised in the app gets its run.
- **The product list comes from the seed.** There is no `create_product` tool yet. New products come from the seed script or a later CSV import.
- **One company per connection.** To switch company, disconnect and reconnect, and choose the other one at sign-in (`list_my_companies` says so).
- **Clients without extensions.**
  - Events: `list_recent_events` (fallback tool).
  - Skills: `load_skill` and `get_company_playbook`.
  - Elicitation: the two-call `confirmation_token`.
  - Widgets: every tool also returns a text summary.
- **Sample data.** The 43 products and 5 suppliers follow A&U's categories, but the names, prices, quantities and supplier names are samples, to be replaced with A&U's own list (CLIENT.md, next steps).

## Demo script (3 minutes)

1. **(0:00) The problem.** "A&U sells about 43 solar products. Today the owner tracks stock and orders in Excel." Show Claude connected to Stockroom Inventory.
2. **(0:20) Inventory monitoring.** Ask "Which items are running low?" The **stock table** opens with the low and out-of-stock rows.
3. **(0:45) Reorder.** Ask "What should we reorder this week?" The **reorder form** suggests quantities by supplier. Raise the order for Sunrise Solar Distributors, and the **purchase-order card** shows it waiting for approval.
4. **(1:20) Approval.** As the manager, say "Approve PO-1005". The confirmation appears, and the card moves to approved, then sent, with an expected date.
5. **(1:50) Delivery.** Say "The delivery for PO-1005 arrived". Stock goes up, and "What happened to PNL-JNK-585?" shows the receipt.
6. **(2:15) Finance.** Ask "How is the stockroom doing this month?" The **KPI dashboard** shows stock value, sales, margin and open orders.
7. **(2:40) Safety and isolation.** Sign in as staff: "Approve PO-1005" is refused, because only a manager can. Then ask about PO-1003 in ChatGPT signed in to the sample hardware store: "No purchase order PO-1003 in your company".

## Price

**Running costs per month, for A&U's size** (a few staff, about 43 products, a few hundred tool calls a day):

| Item | Cost | Why |
| --- | --- | --- |
| Cloudflare Workers Paid plan | $5.00 | Workers, Durable Objects, Queues, Workflows, Hyperdrive and D1 at this volume all fit in the plan's included amounts |
| Neon (Launch, pay for what you use) | about $3 to $5 | Compute at $0.106 per CU-hour on a 0.25 CU compute that scales to zero (roughly 30 to 40 active hours a month), plus storage under 1 GB at $0.35 per GB-month |
| Claude or ChatGPT seats | paid by the client | Their own subscriptions; the server needs no model API |
| **Total infrastructure** | **about $8 to $10 a month** (about PKR 2,300 to 2,800 at around PKR 280 to the dollar) | |

The Neon and Cloudflare figures are from their pricing pages in December 2026. Check them again before quoting.

**Suggested price for A&U: PKR 15,000 a month**, for up to 5 users. It covers hosting, support, monthly fixes and one small change a month. There is also a one-time setup of **PKR 25,000**: loading A&U's real catalogue and suppliers, setting up accounts, and training.

- **Reasoning.** Infrastructure is under 20% of the monthly fee. The rest pays for support and changes. If the app saves the owner even one late or missed reorder a month, it pays for itself on a single inverter's margin (about PKR 23,000 on a 6 kW Growatt).
- **An enterprise customer** on its own database would pay more, for example PKR 45,000 a month. That covers the second database and the security review.

The price actually offered to A&U, and his reaction, are in CLIENT.md.

## Which service I would sell first

I agree with selling this first: stock should never run out, because running out affects the company's reputation. I would sell **"stock never runs out"** as a result, to small solar and electrical shops like A&U. The app watches stock, proposes the reorder by the shop's own rules, and chases late deliveries. The price would be **per order handled**: for example PKR 500 for each purchase order raised, approved and received through the app, with a monthly minimum of PKR 10,000. The shop pays for orders that arrived on time, not for software.

## Skipped or done by hand

- **Neon.** No new Neon project or branch: the free plan's 10 branches are all used. This step's own databases (`step21*`) are on branch `step-13`. `neondb`, `tenant_enterprise` and other steps' databases were not touched.
- **Done outside the code, on 10 December 2026:**
  - created this step's D1 databases, queues and DLQs, Hyperdrive configs (caching off, user `stockroom_app`) and rate-limit namespaces;
  - applied the auth migrations to staging and production;
  - **copied the sign-in accounts from step 20's D1** into production with `wrangler d1 export --no-schema` (tables user, account, organization, member and tenant), then deleted the dump;
  - created the A&U EnergyDynamics company with my account as owner;
  - seeded the three companies;
  - set new `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` for staging and production (generated and piped to Wrangler, never printed);
  - ran every Wrangler, Neon and npm command with `NODE_OPTIONS=--dns-result-order=ipv4first`.
- **Architecture check, deliberate crossing.** ARCHITECTURE.md records it: a `pg` import in `src/inventory.ts` failed rule A1, and the edit was undone.

## Videos

- Demo video (up to 3 minutes): https://youtu.be/2qyP_2LVgVM
- Project defence (up to 10 minutes): https://youtu.be/2Svnb1SH-4s

## Reflection

- **What I learned:** From this I learned to deal with a real client and to manage his business.
- **What was hard, and how I got past it:** The hardest part was that the tests and evals took time, but gradually everything was done properly.
- **What I will learn next on my own:** I will find real clients and work for them.
