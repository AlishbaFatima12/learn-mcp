# Automated eval results (evals/tool-choice.json)

Written by `npm run evals` on 2026-12-09T16:16:02.961Z. Model `claude-opus-5-5`. Tool definitions from tools/list on https://learn-mcp-step-19.alishbafatima25.workers.dev/mcp.

## Part 1: choice only (28 of 30 passed)

Claude saw the tool definitions and each prompt; nothing ran. `args` lists expected arguments it got wrong; `widget` is the chosen tool's widget.

| id | expected | chosen | args | widget | pass |
| --- | --- | --- | --- | --- | --- |
| sales-by-product-march | get_sales_summary | get_sales_summary | ok | ui://stockroom/sales-chart.html | true |
| monthly-revenue | get_sales_summary | get_sales_summary | ok | ui://stockroom/sales-chart.html | true |
| best-customers | get_sales_summary | answer_business_question | group_by=undefined |  | true |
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

## Part 2: through the MCP connector (15 of 17 passed)

The live server was attached with only its read-only tools enabled. `ran` is whether the server answered without an error. No widgets here: see the manual pass.

| id | expected | chosen | args | ran | pass |
| --- | --- | --- | --- | --- | --- |
| sales-by-product-march | get_sales_summary | get_sales_summary | ok | ok | true |
| monthly-revenue | get_sales_summary | get_sales_summary | ok | ok | true |
| best-customers | get_sales_summary | answer_business_question | group_by=undefined | ok | true |
| orders-for-customer | list_orders | list_orders | ok | ok | true |
| orders-with-product | list_orders | list_orders | ok | ok | true |
| one-order | get_order | get_order | ok | ok | true |
| view-draft | view_draft | view_draft | ok | ok | true |
| import-status | get_import_status | get_import_status | ok | error | false |
| report-status | get_report_status | get_report_status | ok | error | false |
| whats-new | list_recent_events | list_recent_events | ok | ok | true |
| discount-policy | search_sales_policy | search_sales_policy | ok | ok | true |
| find-tea-products | find_products | find_products | ok | ok | true |
| inactive-customers | answer_business_question | answer_business_question | ok | ok | true |
| describe-schema | describe_schema | describe_schema | ok | ok | true |
| company-settings | get_company_settings | get_company_settings | ok | ok | true |
| list-members | list_company_members | list_company_members | ok | ok | true |
| playbook-target | get_company_playbook | get_company_playbook | ok | ok | true |
