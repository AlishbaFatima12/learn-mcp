import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built from widgets/ by `npm run build:widgets` (scripts/build-widgets.mjs),
// which every other script runs first. Git-ignored: it's build output.
import { ORDER_FORM_HTML, ORDERS_TABLE_HTML, SALES_CHART_HTML, TASK_STATUS_HTML } from "./widgets.generated";

/**
 * The MCP Apps widgets (book lessons 20.3 and 20.9). Each one is a fixed
 * screen: a self-contained React page the host renders in a sandboxed iframe
 * when a tool that points at it returns. The page holds no data of its own:
 * the data arrives in the tool result, so the same page serves every company,
 * and anything it fetches later goes through tools/call with the user's own
 * token, where the tenant is resolved again.
 */
export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    name: "Orders table",
    description: "The company's orders as a table, with the order lines on a click and more pages on request.",
    html: ORDERS_TABLE_HTML,
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    name: "Sales chart",
    description: "Revenue by month, product or customer as a bar chart, with the totals.",
    html: SALES_CHART_HTML,
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    name: "Order form",
    description: "A form to pick a customer, products and quantities, which creates the order through create_order.",
    html: ORDER_FORM_HTML,
  },
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    name: "Task status",
    description: "A sales report's progress while it runs (current step, pages read), then the finished report.",
    html: TASK_STATUS_HTML,
  },
} as const;

export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(server, widget.name, widget.uri, { description: widget.description }, async () => ({
      contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
    }));
  }
}
