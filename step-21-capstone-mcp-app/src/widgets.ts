import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built from widgets/ by `npm run build:widgets` (scripts/build-widgets.mjs),
// which every other script runs first. Git-ignored: it's build output.
import { DASHBOARD_HTML, PO_CARD_HTML, REORDER_FORM_HTML, STOCK_TABLE_HTML } from "./widgets.generated";

/**
 * Stockroom Inventory's four screens, built from one small React library
 * (widgets/lib.tsx) with the host's theme. Each page holds no data of its
 * own: the data arrives in the tool result, so the same page serves every
 * company, and anything it fetches later goes through tools/call with the
 * user's own token, where the tenant is resolved again.
 *
 * The descriptions say what each screen is FOR, so the model can pick the
 * right one from the user's intent.
 */
export const WIDGETS = {
  stockTable: {
    uri: "ui://stockroom-inventory/stock-table.html",
    name: "Stock table",
    description: "Products with quantity on hand, reorder point, on order, value and a low/out status, with filters and more pages. For 'what's in stock' and 'what is running low'. Opened by list_stock.",
    html: STOCK_TABLE_HTML,
  },
  reorderForm: {
    uri: "ui://stockroom-inventory/reorder-form.html",
    name: "Reorder form",
    description: "The products that need reordering with suggested quantities, grouped by supplier, editable, submitted as a purchase order through create_purchase_order. For 'reorder what's low'. Opened by open_reorder_form.",
    html: REORDER_FORM_HTML,
  },
  poCard: {
    uri: "ui://stockroom-inventory/po-card.html",
    name: "Purchase-order card",
    description: "One purchase order: supplier, lines, total, status and its timeline (raised, approved, sent, expected, reminders, received), with a delivery button for sent orders. For 'where is PO-1004'. Opened by get_purchase_order and create_purchase_order.",
    html: PO_CARD_HTML,
  },
  dashboard: {
    uri: "ui://stockroom-inventory/dashboard.html",
    name: "Inventory dashboard",
    description: "KPIs (stock value, low and out of stock, open orders, approvals waiting, overdue deliveries, this month's sales, margin and goods received), stock value by category, items needing attention and open orders. For overviews. Opened by show_inventory_dashboard.",
    html: DASHBOARD_HTML,
  },
} as const;

export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(server, widget.name, widget.uri, { description: widget.description }, async () => ({
      contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
    }));
  }
}
