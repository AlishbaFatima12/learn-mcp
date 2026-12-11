# Changelog

Stockroom Inventory (step 21). Versions follow semantic versioning (RELEASE.md, section 1). `GET /` and the MCP server info report the version.

## 2.0.0 (10 December 2026)

A new product on the step 20 base: Stockroom Inventory, first for A&U EnergyDynamics (solar equipment, Pakistan). MAJOR, because every step 20 sales tool is gone.

### Added

- **Stock**: `list_stock` (stock table screen), `get_product`, `record_stock_movement` (sale, return, write-off), `record_stock_count` (manager, confirms first), `set_reorder_level` (manager).
- **Suppliers**: `list_suppliers`, `save_supplier` (manager).
- **Purchase orders**: `open_reorder_form` (reorder form screen), `create_purchase_order`, `list_purchase_orders`, `get_purchase_order` (purchase-order card screen), `decide_purchase_order` (manager, confirms first), `confirm_delivery`, `cancel_purchase_order` (manager, confirms first).
- **Dashboard**: `show_inventory_dashboard` (KPI dashboard screen).
- **Workflow**: `PurchaseOrderWorkflow`, one durable run per order: automatic approval under the company's threshold, else up to 7 days' wait for a manager (re-checked when it acts), sent with an expected date from the supplier's lead time, then a daily `po.delivery_overdue` reminder while the delivery is late.
- **Events**: `stock.low`, `po.approved`, `delivery.received`, `po.delivery_overdue` (managers only), over the Events extension and the `subscribe_to_events` / `list_recent_events` fallback.
- **Skills**: the shared `weekly-reorder-review` skill and each company's `company-playbook` (reorder rules and approvers), with `load_skill` / `get_company_playbook` as fallbacks.
- **Roles**: `manager` and `staff` (from Better Auth's owner/admin and member).
- **Environments**: staging (`learn-mcp-step-21-staging`) and production (`learn-mcp-step-21`), each with its own D1, queue, DLQ, Workflow, Hyperdrive configs, rate-limit namespace and Neon databases; CI deploys staging, runs the live cross-tenant check, then waits for approval before production.
- **Data**: an 8-table schema in 3NF (`db/migrations/0001`), row-level security forced on every table and a connector role with column-level UPDATE and no DELETE (`0002`); `npm run db:seed` with the A&U solar catalogue (43 sample products), a sample hardware store and a sample enterprise wholesaler.
- **Evals**: 25 prompts from staff and managers (`evals/tool-choice.json`).

### Removed

- Every step 20 sales, search, import, report, draft, task and billing tool, the KV settings cache and Stripe.
