import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built from widgets/ by `npm run build:widgets` (scripts/build-widgets.mjs),
// which every other script runs first. Git-ignored: it's build output.
import { DASHBOARD_HTML, KPI_CARD_HTML, ORDER_FORM_HTML, ORDERS_TABLE_HTML, PLAN_CARD_HTML, SALES_CHART_HTML, TASK_STATUS_HTML } from "./widgets.generated";

/**
 * The widget library (book lessons 20.3, 20.9 and 20.10). Step 19 builds
 * every widget from the same small set of React parts (widgets/lib.tsx: KPI
 * card, table, bar chart, form field, report summary) with one theme, so the
 * model composes screens from approved parts instead of writing its own HTML.
 * Each page holds no data of its own: the data arrives in the tool result, so
 * the same page serves every company, and anything it fetches later goes
 * through tools/call with the user's own token, where the tenant is resolved again.
 *
 * The descriptions say what each screen is FOR, so the model can tell them apart.
 */
export const WIDGETS = {
  kpiCard: {
    uri: "ui://stockroom/kpi-card.html",
    name: "KPI card",
    description: "Headline numbers for one period (revenue, orders, average order, vs the period before, target, projection). For 'how did we do?' and forecast questions. Opened by get_sales_kpis.",
    html: KPI_CARD_HTML,
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    name: "Sales chart",
    description: "Revenue as a bar chart by month (a trend), product or customer (a ranking), with the totals. For trend and top-N questions. Opened by get_sales_summary.",
    html: SALES_CHART_HTML,
  },
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    name: "Orders table",
    description: "Individual orders as a table, with the order lines on a click and more pages on request. For 'show me the orders…' questions. Opened by list_orders.",
    html: ORDERS_TABLE_HTML,
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    name: "Order form",
    description: "A form to pick a customer, products and quantities, which creates the order through create_order. For entering an order by hand. Opened by open_order_form.",
    html: ORDER_FORM_HTML,
  },
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    name: "Sales report",
    description: "A sales report's progress while it runs (current step, pages read), then the finished report. For long reports. Opened by generate_sales_report and get_report_status.",
    html: TASK_STATUS_HTML,
  },
  dashboard: {
    uri: "ui://stockroom/dashboard.html",
    name: "Sales dashboard",
    description: "Several views on one screen, composed from the panels the model picks (KPIs, trend, top products, top customers, recent orders, draft, imports, reports). For overviews and 'what's pending' questions. Opened by show_sales_dashboard.",
    html: DASHBOARD_HTML,
  },
  planCard: {
    uri: "ui://stockroom/plan-card.html",
    name: "Plan and usage",
    description: "The company's plan, this month's usage against its limit and when it resets, and for owners and admins a button that opens Stripe's checkout outside the chat (no payment inside the card). For plan, usage and billing questions. Opened by get_my_plan.",
    html: PLAN_CARD_HTML,
  },
} as const;

export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(server, widget.name, widget.uri, { description: widget.description }, async () => ({
      contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
    }));
  }
}
