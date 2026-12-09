# Tool set review (step 17)

The server has 32 tools (`evals/tools.snapshot.json`). Every extra tool is one more thing the model can choose wrongly, so this review looks at the whole set, not one tool at a time: which tools overlap, or could each answer the same request.

**Status:** these are proposals, written from the tool descriptions and the eval set before any eval results existed. **Nothing has been changed.** Each one is for you to decide (accept, change or reject), after the manual pass in `evals/results-manual.md` shows whether the model really confuses them. Record each decision in the table at the end. A change to a description changes `evals/tools.snapshot.json`, so `test/tools-contract.test.ts` fails until you update the snapshot on purpose (`npm test -- test/tools-contract.test.ts -u`), then rerun the evals.

| # | Tools that overlap | Requests that could go to either | Proposal | Eval cases that will show it |
| --- | --- | --- | --- | --- |
| 1 | `list_recent_events`, `list_orders`, `get_sales_summary` | "What's new?", "Anything I missed?" | Keep all three. Start `list_recent_events`' description with "What's new for me:" and say it lists events delivered to the user (new orders, thresholds); add to `list_orders` "For order history, not for 'what's new'". | `whats-new`, `orders-for-customer` |
| 2 | `start_sales_report`, `generate_sales_report` | "Prepare the 2025 year-end report" | Merge: both start the same Workflow; `generate_sales_report` also runs as an MCP Task and covers 1 to 24 months. Remove `start_sales_report` (or rename it `start_year_end_report` and say "a single calendar year, no task"). | `year-end-report`, `long-report-task` |
| 3 | `create_order`, `open_order_form`, `add_to_draft` + `submit_draft`, `bulk_import_orders` | "Place an order for…" | Keep, but make the choice explicit in each description: complete order in one message → `create_order`; the user wants to fill it in themselves → `open_order_form`; building an order over several messages → `add_to_draft`; a CSV of many orders → `bulk_import_orders`. | `create-order`, `open-order-form`, `add-to-draft`, `bulk-import` |
| 4 | `get_sales_summary`, `answer_business_question` | "Best customers this year", "revenue by month" | Narrow `answer_business_question` to the questions `get_sales_summary` can't answer (inactive customers, repeat customers, price changes, data-quality checks), and drop its overlapping questions (`monthly_revenue`, `best_customers`, `top_products`, `total_revenue`) from its list. | `best-customers`, `monthly-revenue`, `inactive-customers` |
| 5 | `get_company_playbook`, `load_skill`, `search_sales_policy` | "What's our target?", "What discount can I give?" | Keep. Say in `get_company_playbook` "targets and how this company works"; in `search_sales_policy` "rules on discounts, returns and credit, with citations". `load_skill` is for running a procedure, not for reading a fact. | `playbook-target`, `discount-policy` |
| 6 | `describe_schema`, `compare_designs` | "What tables do we have?" | Remove from the sales assistant: they are step 5's teaching tools (schema and the 1NF to 3NF comparison), not a sales manager's task. If kept, mark them "for the developer". | `describe-schema` |
| 7 | `list_my_companies`, `get_company_settings` | "Which company am I in?" | Keep; low risk. `list_my_companies` lists companies, `get_company_settings` the current company's currency and fiscal year. | `company-settings` |

## Decisions

| # | Decision (accept / change / reject) | Why | Done in commit |
| --- | --- | --- | --- |
| 1 |  |  |  |
| 2 |  |  |  |
| 3 |  |  |  |
| 4 |  |  |  |
| 5 |  |  |  |
| 6 |  |  |  |
| 7 |  |  |  |
