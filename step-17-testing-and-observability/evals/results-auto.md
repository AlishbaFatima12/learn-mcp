# Automated eval results

Written by `npm run evals` on 2026-12-07T15:38:26.881Z. Model `claude-opus-5-5`. Tool definitions from evals/tools.snapshot.json (tools/list in the test runtime).

## Part 1: choice only (27 of 30 passed)

Claude saw the tool definitions and each prompt; nothing ran. `args` lists expected arguments it got wrong; `widget` is the chosen tool's widget.

| id | expected | chosen | args | widget | pass |
| --- | --- | --- | --- | --- | --- |
| sales-by-product-march | get_sales_summary | get_sales_summary | ok | ui://stockroom/sales-chart.html | true |
| monthly-revenue | get_sales_summary | get_sales_summary | ok | ui://stockroom/sales-chart.html | true |
| best-customers | get_sales_summary | list_orders | group_by=undefined | ui://stockroom/orders-table.html | false |
| orders-for-customer | list_orders | list_orders | ok | ui://stockroom/orders-table.html | true |
| orders-with-product | list_orders | list_orders | ok | ui://stockroom/orders-table.html | true |
| one-order | get_order | get_order | ok |  | true |
| open-order-form | open_order_form | open_order_form | ok | ui://stockroom/order-form.html | true |
| create-order | create_order | create_order | ok |  | true |
| add-to-draft | add_to_draft | add_to_draft | ok |  | true |
| view-draft | view_draft | view_draft | ok |  | true |
| clear-draft | clear_draft | clear_draft | ok |  | true |
| submit-draft | submit_draft | view_draft | ok |  | false |
| bulk-import | bulk_import_orders | bulk_import_orders | ok |  | true |
| import-status | get_import_status | get_import_status | ok |  | true |
| year-end-report | start_sales_report | start_sales_report | ok |  | true |
| long-report-task | generate_sales_report |  | ok |  | false |
| report-status | get_report_status | get_report_status | ok | ui://stockroom/task-status.html | true |
| approve-report | approve_report | approve_report | ok |  | true |
| subscribe-orders | subscribe_to_events | subscribe_to_events | ok |  | true |
| subscribe-threshold | subscribe_to_events | subscribe_to_events | ok |  | true |
| whats-new | list_recent_events | list_recent_events | ok |  | true |
| discount-policy | search_sales_policy | search_sales_policy | ok |  | true |
| find-tea-products | find_products | find_products | ok |  | true |
| inactive-customers | answer_business_question | answer_business_question | ok |  | true |
| describe-schema | describe_schema | describe_schema | ok |  | true |
| company-settings | get_company_settings | get_company_settings | ok |  | true |
| change-currency | update_company_settings | update_company_settings | ok |  | true |
| invite-member | invite_member | invite_member | ok |  | true |
| list-members | list_company_members | list_company_members | ok |  | true |
| playbook-target | get_company_playbook | get_company_playbook | ok |  | true |

## Part 2: through the MCP connector

Not run: set EVAL_MCP_URL and EVAL_MCP_TOKEN (an access token for a test user of the live server) to run it.
