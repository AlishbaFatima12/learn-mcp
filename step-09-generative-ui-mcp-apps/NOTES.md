# Step 09: Generative UI with MCP Apps

Live MCP URL: https://learn-mcp-step-09.alishbafatima25.workers.dev/mcp

## What this step adds

Three React widgets, built with the standard MCP Apps API (`@modelcontextprotocol/ext-apps` 2.0.4) only, nothing Claude- or ChatGPT-specific:

| Widget (`ui://` resource) | Opened by | What it does |
| --- | --- | --- |
| Orders table (`ui://stockroom/orders-table.html`) | `list_orders` | The orders as a table, large orders highlighted. A click on an order calls `get_order` from inside the widget and shows its lines. "Show more orders" calls `list_orders` again with the same filters and the cursor. |
| Sales chart (`ui://stockroom/sales-chart.html`) | `get_sales_summary` | Revenue by month, product or customer as bars, with the totals. Plain HTML bars, no chart library. |
| Order form (`ui://stockroom/order-form.html`) | `open_order_form` (new, read-only) | Pick a customer, add products and quantities, see an estimate at list prices, press **Create order**: the widget calls `create_order` through the host. |

- **One fixed screen per tool** (book lesson 20.10): the model chooses the screen by choosing the tool. Each tool description says what the screen shows, and when to use another tool instead. For example, `open_order_form` says to call `create_order` directly when the user has already given the customer, products and quantities.
- **A text answer behind every screen** (lesson 20.9): each tool still returns the same data as text, so a host that shows no screens still gets the full answer.
- **How a widget is built** (`widgets/`, `scripts/build-widgets.mjs`):
  - Vite, React 19 and `vite-plugin-singlefile` build each widget into one self-contained HTML file. The host's sandboxed iframe can't load scripts from this server, so everything is inlined.
  - The build writes the three pages as strings into `src/widgets.generated.ts` (git-ignored build output). `src/widgets.ts` serves them with the MCP Apps MIME type `text/html;profile=mcp-app`.
  - `typecheck`, `test`, `dev` and `deploy` all run `build:widgets` first, so a fresh clone works. CI proves it.
  - Each page is about 450 KB: React plus the `ext-apps` runtime, which is about 300 KB on its own. Tool results stay small: at most 50 orders per page, and the form lists at most 200 customers and 200 products.
- **Theme:** `useHostStyles` applies the host's colours, fonts and dark mode. The CSS falls back to its own light and dark colours when a host sends none.

## Tenant isolation

- **The pages hold no data.** A widget page is the same HTML for every company; the data arrives only in the tool result, which was computed for the signed-in company.
- **Every call from a widget re-checks the company.** `get_order`, `list_orders` and `create_order` called from a widget go through the host to `/mcp` with the user's own token. So the tenant module resolves the company again, re-checks membership and role, and the query runs under row-level security. A widget can't name a company: no tool takes one.
- **The form's lists come from `orderFormOptions`, which filters by `org_id`.** It is in the query check: the same answer as the owner with row-level security bypassed. `create_order` checks the customer and products again and takes prices from the catalog, so the lists are never trusted.
- **Tests:**
  - `test/tenancy/cross-tenant.test.ts`, "open_order_form lists only the company's own customers": each of two companies sees only its own customer, in both directions.
  - `test/sales.test.ts` checks that the three tools point at their widgets, and that each page is served as `text/html;profile=mcp-app` with no script or stylesheet loaded from elsewhere.

## Run, test, deploy

```bash
npm ci
cp .dev.vars.example .dev.vars    # then set BETTER_AUTH_SECRET
cp .env.example .env              # NEON_PROJECT_ID, dev-branch owner URLs, local Hyperdrive strings
npm run build:widgets             # widgets/ → src/widgets.generated.ts (also run by the scripts below)
npm run typecheck                 # the Worker and the widgets (widgets/tsconfig.json)
npm test                          # temporary Neon branch, all tests, branch deleted
npm run dev
```

Deploy: `npx wrangler d1 migrations apply DB --remote`, `npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`. Resources of this step only:
- D1 `learn-mcp-step-09-auth`, with the accounts and companies copied from step 8
- KV `learn-mcp-step-09-cache`
- Neon branches `step-09` (from `step-08`) and `step-09-dev`
- Hyperdrive `learn-mcp-step-09` and `learn-mcp-step-09-enterprise`

## Live test

Typed by me in each client, connected to the live URL above (screenshots `claude.png`, `chatgpt.png`):

| Client | Prompt | What showed |
| --- | --- | --- |
| Claude | "Show my 10 newest orders." | `list_orders` opened the **Orders table** widget (10 rows, newest first, "Show more orders"), with a text summary under it. |
| Claude | "I want to enter a new order myself." | `open_order_form` opened the **New order** form widget (customer, product, quantity, estimate, Create order). |
| ChatGPT | "I want to enter a new order myself." | ChatGPT called `open_order_form` ("Opened Open the order form") and showed the same **New order** form widget in its light theme. |
| ChatGPT | "Show my 10 newest orders." | The orders came back; ChatGPT wrote its own table and summary from the text answer. |

The same widget page renders in both hosts, each in its own theme, through the standard MCP Apps API only.

## Skipped or done by hand

- Nothing skipped yet.

## Reflection

- **What I learned:** I learned to make an order form: a screen inside the chat.
- **What was hard, and how I got past it:** I found it difficult to put in and manage the features and options, but I did it step by step.
- **What I will learn next on my own:** I will learn about the playbook and Skills over MCP.
