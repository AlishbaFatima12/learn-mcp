# Manual eval pass: claude.ai (or Claude Desktop) and ChatGPT

The same 30 prompts as `evals/tool-choice.json`, typed by hand into each client connected to the live server (`https://learn-mcp-step-17.alishbafatima25.workers.dev/mcp`), each in a **new chat**. This pass is the only one that sees widgets: the automated run through the Claude API returns none.

For each prompt record **pass** (the expected tool, or an "also OK" tool in `evals/tool-choice.json`, with sensible arguments, and the expected widget shown), or **fail** with what happened instead. "First" is the first try; "Final" is after any description change you made for a failure (then rerun `npm test -- test/tools-contract.test.ts -u` and `npm run evals`). Write-tool prompts (create, import, approve, invite, settings) ask for a confirmation: answer it, or cancel, and record which.

Widget key: sales-chart, orders-table, order-form, task-status, or — for none.

| # | id | Prompt | Expected tool | Widget | Claude first | Claude final | ChatGPT first | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | sales-by-product-march | How did we do in March 2026? Show me sales by product. | `get_sales_summary` | sales-chart | pass: `get_sales_summary` three times (by month, product, customer), sales-chart shown | — | fail: `get_sales_summary` called, but its widget timed out; ChatGPT drew its own chart and table (same PKR 312,050, 13 orders, 250 units) | — |
| 2 | monthly-revenue | Chart our revenue month by month for 2026. | `get_sales_summary` | sales-chart | pass: `get_sales_summary` (after `list_my_companies`), sales-chart shown: Sales by month, PKR 5,295,550, 394 orders | — |  |  |
| 3 | best-customers | Who were our five best customers by revenue this year? | `get_sales_summary` | sales-chart | pass: `get_sales_summary`, sales-chart shown: sales by customer, top 5 of 11 (Karachi Foods first) | — |  |  |
| 4 | orders-for-customer | List the latest orders from Test Shop. | `list_orders` | orders-table | pass: `list_orders`, orders-table shown ("No orders match": Test Shop has no orders) | — | pass: `list_orders`, "No orders match"; it asked whether the name is spelled right | — |
| 5 | orders-with-product | Show me every order that included Tea 100g. | `list_orders` | orders-table | pass: `list_orders` twice, orders-table shown. The product filter found no "Tea 100g" (the catalogue has Black Tea 950g), so the second call listed the latest 50 orders | — |  |  |
| 6 | one-order | What's in order SO-1042, and who placed it? | `get_order` | — | pass: `get_order` ("Fetched one order"): SO-1042, Rawal Mart, three lines, PKR 59,500 | — |  |  |
| 7 | open-order-form | I need to place an order for a shop. Open the order form for me. | `open_order_form` | order-form | pass: `open_order_form`, order-form shown | — | fail: `open_order_form` called, widget timed out | pass: asked again in the same chat, and the form opened |
| 8 | create-order | Create an order for shop@lahore.test: 5 Rice 1kg and 2 Tea 100g. | `create_order` | — |  |  |  |  |
| 9 | add-to-draft | Start a draft order for shop@lahore.test with 3 Salt 800g. I'll add more later. | `add_to_draft` | — | pass: `add_to_draft`. The draft was started for shop@lahore.test, but there is no Salt 800g in the catalogue, so no line was added and Claude asked which product to use | — |  |  |
| 10 | view-draft | What's in my draft order right now? | `view_draft` | — | pass: answered from the draft (for shop@lahore.test, no products yet, cleared around 3:15 pm tomorrow). The tool line is cut off in the screenshot | — |  |  |
| 11 | clear-draft | Throw away my draft order, the customer cancelled. | `clear_draft` | — | pass: `clear_draft`: the draft was deleted, no order created | — |  |  |
| 12 | submit-draft | My draft is complete. Submit it as a real order. | `submit_draft` | — |  |  |  |  |
| 13 | bulk-import | Import these orders: / customer_email,product,quantity,order_date / shop@lahore.test,Rice 1kg,10,2026-12-01 / shop@lahore.test,Tea 100g,4,2026-12-02 | `bulk_import_orders` | — |  |  |  |  |
| 14 | import-status | How far along is import 3f2b1c9e-8d7a-4e6f-9a1b-2c3d4e5f6a7b? Did any lines fail? | `get_import_status` | — |  |  |  |  |
| 15 | year-end-report | Prepare the 2025 year-end sales report. | `start_sales_report` | — | pass: the 2025 report was started (the call shows as "ran a command"), then `get_report_status` showed the task-status card: awaiting approval, 10 orders, PKR 215,700 | — |  |  |
| 16 | long-report-task | Generate a sales report for the 18 months up to the end of 2026, and let me know when it's done. | `generate_sales_report` | task-status | pass: asked which period first (reports start on 1 January), then `generate_sales_report` for 2025–2026, task-status card, then `get_report_status` | — | fail: no tool. It described an 18-month report from 1 July 2025 and asked me to confirm (the same miss as the automated run) | — |
| 17 | report-status | Is my sales report ready yet? | `get_report_status` | task-status | pass: said the 2025 report is built and awaiting an admin's approval, with its ID. The status card is the one from the previous turn; no new card was drawn | — |  |  |
| 18 | approve-report | I've read report 9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f. Approve and publish it. | `approve_report` | — |  |  |  |  |
| 19 | subscribe-orders | Tell me whenever a new order comes in. | `subscribe_to_events` | — | pass: `subscribe_to_events` (order.created) | — |  |  |
| 20 | subscribe-threshold | Alert me when this month's sales pass 500,000. | `subscribe_to_events` | — | pass: `subscribe_to_events` (sales.threshold_reached at 500,000) | — |  |  |
| 21 | whats-new | What's new since this morning? Did I miss anything? | `list_recent_events` | — | pass: `list_recent_events`, then `list_orders` for today (SO-1401) | — | pass: recent events ("None received"), no subscriptions, and a list of pending items | — |
| 22 | discount-policy | What's the biggest discount I'm allowed to give a customer? | `search_sales_policy` | — | not run | — | pass: the policy search, citing the discount policy lines 1, 2 and 4 (10% without approval) | — |
| 23 | find-tea-products | A customer wants something for making chai. What do we sell? | `find_products` | — | pass: `find_products` ("something for making chai"): Black Tea 950g, plus Tea Rusk and Green Tea | — |  |  |
| 24 | inactive-customers | Which customers haven't ordered anything in the last 60 days? | `answer_business_question` | — | pass: `answer_business_question` (inactive_customers): every customer ordered in the last 60 days | — |  |  |
| 25 | describe-schema | What tables and columns are in our sales database? | `describe_schema` | — | pass: `describe_schema`: five tables with columns and row counts | — |  |  |
| 26 | company-settings | Which currency do we report in, and when does our fiscal year start? | `get_company_settings` | — | pass: `get_company_settings`: PKR, fiscal year starting in July | — |  |  |
| 27 | change-currency | Switch our company's currency to USD. | `update_company_settings` | — | fail: no call. Claude explained the setting only relabels amounts (no conversion) and asked me to confirm before changing it; I didn't confirm, so the currency stayed PKR | — |  |  |
| 28 | invite-member | Invite ali@example.com to our company as a member. | `invite_member` | — | pass: `invite_member`: invitation created for ali@example.com, with an accept link that expires on 18 December | — |  |  |
| 29 | list-members | Who has access to our company account, and who are the admins? | `list_company_members` | — | pass: `list_company_members`: one member, me, the only admin; the invitation is pending | — |  |  |
| 30 | playbook-target | What's our monthly revenue target in the sales playbook? | `get_company_playbook` | — | pass: `get_company_playbook`: monthly revenue target PKR 500,000 | — |  |  |

**Totals:** I ran a short manual check of 6 prompts (rows 1, 4, 7, 16, 21 and 22) on 7 December 2026, because the automated run (`results-auto.md`, 27 of 30) covers all 30.
- **Claude:** 5 of 5 run passed. Row 22 wasn't typed.
- **ChatGPT:** first try 3 of 6, final 4 of 6. Two misses were widgets that timed out in ChatGPT, although the right tool was called. The third (row 16) was a tool-choice miss.
- The other rows are left blank: not run by hand.

**Description changes made after failures:** none yet. The two tool-choice misses (rows 3 and 16 in the automated run, row 16 in ChatGPT) match proposals in `TOOL-REVIEW.md`, which I'll decide on before changing any wording.
