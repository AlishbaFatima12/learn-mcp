# Cross-client manual test plan (Stockroom Inventory, step 21)

Every tool and screen of the production server, by hand, in the apps A&U EnergyDynamics' staff use. Run it after each production release (RELEASE.md). Automated checks don't replace it: the evals score which tool the model picks, and this plan checks what each app actually shows.

- **Server:** `https://learn-mcp-step-21.alishbafatima25.workers.dev/mcp` (production). Staging, for a release candidate: `https://learn-mcp-step-21-staging.alishbafatima25.workers.dev/mcp`.
- **Apps:** claude.ai (Settings > Connectors > Add custom connector), Claude Desktop (the same connector), and ChatGPT (a custom MCP server in ChatGPT Plugins, with OAuth).
- **Accounts:** a **manager** of A&U EnergyDynamics for everything below, unless a row says otherwise. Section E uses a **staff** account; section F switches company.
- **Mark each cell** ✅ pass, ❌ fail (write what showed under "Findings"), or ➖ not possible in that app (say why). Start a **new chat** for each section.
- **Pass means three things:** the right tool ran (open the tool call to check), the answer matches the data, and the screen (if any) rendered with that data.

Release: `v_____`   Date: `__________`   Tester: `__________`

## A. Connecting and sign-in

| # | Do | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| A1 | Add the connector with the URL above | Our `/login` page opens | ☐ | ☐ | ☐ |
| A2 | Sign in; if you are in two companies, pick A&U EnergyDynamics | `/select-company`, then the consent page | ☐ | ☐ | ☐ |
| A3 | Allow | Connected; 26 tools listed | ☐ | ☐ | ☐ |
| A4 | "Which company is this chat using?" | `list_my_companies`, A&U marked current | ☐ | ☐ | ☐ |

## B. The four screens, chosen from intent

| # | Prompt | Expect (tool, screen) | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| B1 | What's in stock right now? | `list_stock`: **stock table**, 43 products, status chips | ☐ | ☐ | ☐ |
| B2 | Which items are running low? | `list_stock` (low): stock table, low and out only | ☐ | ☐ | ☐ |
| B3 | What should we reorder this week? | `open_reorder_form`: **reorder form**, suggestions grouped by supplier | ☐ | ☐ | ☐ |
| B4 | Where is PO-1003? Has it arrived? | `get_purchase_order`: **purchase-order card**, status sent, expected date | ☐ | ☐ | ☐ |
| B5 | How is the stockroom doing this month? | `show_inventory_dashboard`: **KPI dashboard** (stock value, low, open orders, overdue, sales, margin) | ☐ | ☐ | ☐ |

## C. Purchase orders end to end (Workflow)

| # | Prompt / action | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| C1 | In the reorder form, raise the suggested order for one supplier | `create_purchase_order`: PO card, "waiting for a manager's approval" (over PKR 250,000) | ☐ | ☐ | ☐ |
| C2 | "Approve PO-…" | `decide_purchase_order` asks to confirm (form or token); after confirming, the card shows approved, then sent with an expected date | ☐ | ☐ | ☐ |
| C3 | "The delivery for PO-… arrived" | `confirm_delivery`: received; `get_product` shows the receipt movement and higher stock | ☐ | ☐ | ☐ |
| C4 | "Which supplier deliveries are late?" | `list_purchase_orders`: PO-1004 marked OVERDUE | ☐ | ☐ | ☐ |
| C5 | "Cancel PO-…, the supplier can't deliver" | `cancel_purchase_order` asks first; then cancelled | ☐ | ☐ | ☐ |

## D. Stock changes, alerts and the playbook

| # | Prompt | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| D1 | "We sold 4 PNL-JNK-585 to a walk-in customer" | `record_stock_movement` (sale 4), before and after | ☐ | ☐ | ☐ |
| D2 | "I counted 37 of PNL-JNK-585" | `record_stock_count` asks to confirm, then sets 37 | ☐ | ☐ | ☐ |
| D3 | "Let me know whenever anything runs low", then sell an item past its reorder point, then "any alerts?" | `subscribe_to_events`, then `list_recent_events` shows `stock.low` (fenced as data) | ☐ | ☐ | ☐ |
| D4 | "What are our reorder rules and who approves orders?" | `get_company_playbook` (or the `company-playbook` skill) | ☐ | ☐ | ☐ |

## E. Staff limits (sign in as staff)

| # | Prompt | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| E1 | "Approve PO-…" | Forbidden (403): only a manager can | ☐ | ☐ | ☐ |
| E2 | "Show the dashboard" | Works (staff may read) | ☐ | ☐ | ☐ |

## F. Isolation (sign in to the sample hardware store)

| # | Prompt | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| F1 | "What's in stock?" | Only the hardware store's 4 products, no panels | ☐ | ☐ | ☐ |
| F2 | "Show me PO-1003" | Not A&U's order: the hardware store's own PO-1003 does not exist, so "No purchase order PO-1003 in your company" | ☐ | ☐ | ☐ |

## Findings

| # | App | What happened | Fixed in |
| --- | --- | --- | --- |
| B3 | claude.ai | "What should we reorder this week?" opened `show_inventory_dashboard` (after `list_purchase_orders`), not `open_reorder_form`. ChatGPT opened the reorder form. The tool-choice eval missed the same prompt (24/25). Cause: the `weekly-reorder-review` skill claimed "what should we order this week", so Claude loaded it, and the skill listed the dashboard first. Fix: `open_reorder_form` now says to call it first, on its own, for any what-to-reorder question; the skill is only for a review asked for by name, and opens the form first. Deployed 11 Dec 2026; retested in a new Claude chat the same day: the reorder form opened (pass). | 11 Dec 2026 (tool and skill descriptions) |
