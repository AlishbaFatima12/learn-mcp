# Automated eval results (evals/dashboard.json)

Written by `npm run evals` on 2026-12-09T16:20:19.526Z. Model `claude-opus-5-5`. Tool definitions from tools/list on https://learn-mcp-step-19.alishbafatima25.workers.dev/mcp.

## Part 1: choice only (20 of 20 passed)

Claude saw the tool definitions and each prompt; nothing ran. `args` lists expected arguments it got wrong; `widget` is the chosen tool's widget.

| id | expected | chosen | args | widget | pass |
| --- | --- | --- | --- | --- | --- |
| kpi-last-quarter | get_sales_kpis | get_sales_kpis | ok | ui://stockroom/kpi-card.html | true |
| kpi-forecast | get_sales_kpis | get_sales_kpis | ok | ui://stockroom/kpi-card.html | true |
| kpi-november | get_sales_kpis | get_sales_kpis | ok | ui://stockroom/kpi-card.html | true |
| kpi-target | get_sales_kpis | get_sales_kpis | ok | ui://stockroom/kpi-card.html | true |
| trend-2026 | get_sales_summary | get_sales_summary | ok | ui://stockroom/sales-chart.html | true |
| top-products-q3 | get_sales_summary | get_sales_summary | ok | ui://stockroom/sales-chart.html | true |
| top-customers-year | get_sales_summary | get_sales_summary | ok | ui://stockroom/sales-chart.html | true |
| orders-basmati | list_orders | list_orders | ok | ui://stockroom/orders-table.html | true |
| orders-latest | list_orders | list_orders | ok | ui://stockroom/orders-table.html | true |
| order-form | open_order_form | open_order_form | ok | ui://stockroom/order-form.html | true |
| full-report | generate_sales_report | start_sales_report | ok |  | true |
| report-status | get_report_status | get_report_status | ok | ui://stockroom/task-status.html | true |
| dash-morning | show_sales_dashboard | show_sales_dashboard | ok | ui://stockroom/dashboard.html | true |
| dash-pending | show_sales_dashboard | show_sales_dashboard | ok | ui://stockroom/dashboard.html | true |
| dash-q3-review | show_sales_dashboard | show_sales_dashboard | ok | ui://stockroom/dashboard.html | true |
| dash-meeting | show_sales_dashboard | show_sales_dashboard | ok | ui://stockroom/dashboard.html | true |
| dash-background | show_sales_dashboard | show_sales_dashboard | ok | ui://stockroom/dashboard.html | true |
| draft-only | view_draft | view_draft | ok |  | true |
| import-status | get_import_status | get_import_status | ok |  | true |
| monthly-review | load_skill | load_skill | ok |  | true |

## Part 2: through the MCP connector (17 of 19 passed)

The live server was attached with only its read-only tools enabled. `ran` is whether the server answered without an error. No widgets here: see the manual pass.

| id | expected | chosen | args | ran | pass |
| --- | --- | --- | --- | --- | --- |
| kpi-last-quarter | get_sales_kpis | get_sales_kpis | ok | ok | true |
| kpi-forecast | get_sales_kpis | get_sales_kpis | ok | ok | true |
| kpi-november | get_sales_kpis | get_sales_kpis | ok | ok | true |
| kpi-target | get_sales_kpis | get_sales_kpis | ok | ok | true |
| trend-2026 | get_sales_summary | get_sales_summary | ok | ok | true |
| top-products-q3 | get_sales_summary | get_sales_summary | ok | ok | true |
| top-customers-year | get_sales_summary | get_sales_summary | ok | ok | true |
| orders-basmati | list_orders | list_orders | ok | ok | true |
| orders-latest | list_orders | list_orders | ok | ok | true |
| order-form | open_order_form | open_order_form | ok | ok | true |
| report-status | get_report_status | get_report_status | ok | error | false |
| dash-morning | show_sales_dashboard | show_sales_dashboard | ok | ok | true |
| dash-pending | show_sales_dashboard | show_sales_dashboard | ok | ok | true |
| dash-q3-review | show_sales_dashboard | show_sales_dashboard | ok | ok | true |
| dash-meeting | show_sales_dashboard | show_sales_dashboard | ok | ok | true |
| dash-background | show_sales_dashboard | show_sales_dashboard | ok | ok | true |
| draft-only | view_draft | view_draft | ok | ok | true |
| import-status | get_import_status | get_import_status | ok | error | false |
| monthly-review | load_skill | load_skill | ok | ok | true |
