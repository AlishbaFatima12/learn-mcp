# Automated eval results (evals/tool-choice.json)

Written by `npm run evals` on 2026-12-11T04:59:13.854Z. Model `claude-opus-5-5`. Tool definitions from tools/list on https://learn-mcp-step-21-staging.alishbafatima25.workers.dev/mcp.

## Part 1: choice only (24 of 25 passed)

Claude saw the tool definitions and each prompt; nothing ran. `args` lists expected arguments it got wrong; `widget` is the chosen tool's widget.

| id | expected | chosen | args | widget | pass |
| --- | --- | --- | --- | --- | --- |
| stock-overview | list_stock | list_stock | ok | ui://stockroom-inventory/stock-table.html | true |
| low-stock | list_stock | list_stock | ok | ui://stockroom-inventory/stock-table.html | true |
| out-of-stock | list_stock | list_stock | ok | ui://stockroom-inventory/stock-table.html | true |
| search-inverters | list_stock | list_stock | ok | ui://stockroom-inventory/stock-table.html | true |
| product-history | get_product | get_product | ok |  | true |
| record-sale | record_stock_movement | record_stock_movement | ok |  | true |
| record-return | record_stock_movement | record_stock_movement | ok |  | true |
| write-off | record_stock_movement | record_stock_movement | ok |  | true |
| stock-count | record_stock_count | record_stock_count | ok |  | true |
| reorder-level | set_reorder_level | set_reorder_level | ok |  | true |
| suppliers | list_suppliers | list_suppliers | ok |  | true |
| add-supplier | save_supplier | save_supplier | ok |  | true |
| reorder-form | open_reorder_form | load_skill | ok |  | false |
| raise-po | create_purchase_order | create_purchase_order | ok | ui://stockroom-inventory/po-card.html | true |
| on-order | list_purchase_orders | list_purchase_orders | ok |  | true |
| awaiting-approval | list_purchase_orders | list_purchase_orders | ok |  | true |
| po-status | get_purchase_order | get_purchase_order | ok | ui://stockroom-inventory/po-card.html | true |
| approve-po | decide_purchase_order | decide_purchase_order | ok |  | true |
| delivery-arrived | confirm_delivery | confirm_delivery | ok |  | true |
| cancel-po | cancel_purchase_order | cancel_purchase_order | ok |  | true |
| dashboard | show_inventory_dashboard | show_inventory_dashboard | ok | ui://stockroom-inventory/dashboard.html | true |
| money-in-stock | show_inventory_dashboard | show_inventory_dashboard | ok | ui://stockroom-inventory/dashboard.html | true |
| late-deliveries | list_purchase_orders | list_purchase_orders | ok |  | true |
| low-alerts | subscribe_to_events | subscribe_to_events | ok |  | true |
| reorder-rules | get_company_playbook | get_company_playbook | ok |  | true |

## Part 2: through the MCP connector (13 of 14 passed)

The live server was attached with only its read-only tools enabled. `ran` is whether the server answered without an error. No widgets here: see the manual pass.

| id | expected | chosen | args | ran | pass |
| --- | --- | --- | --- | --- | --- |
| stock-overview | list_stock | list_stock | ok | ok | true |
| low-stock | list_stock | list_stock | ok | ok | true |
| out-of-stock | list_stock | list_stock | ok | ok | true |
| search-inverters | list_stock | list_stock | ok | ok | true |
| product-history | get_product | get_product | ok | ok | true |
| suppliers | list_suppliers | list_suppliers | ok | ok | true |
| reorder-form | open_reorder_form | load_skill | ok | ok | false |
| on-order | list_purchase_orders | list_purchase_orders | ok | ok | true |
| awaiting-approval | list_purchase_orders | list_purchase_orders | ok | ok | true |
| po-status | get_purchase_order | get_purchase_order | ok | ok | true |
| dashboard | show_inventory_dashboard | show_inventory_dashboard | ok | ok | true |
| money-in-stock | show_inventory_dashboard | show_inventory_dashboard | ok | ok | true |
| late-deliveries | list_purchase_orders | list_purchase_orders | ok | ok | true |
| reorder-rules | get_company_playbook | get_company_playbook | ok | ok | true |
