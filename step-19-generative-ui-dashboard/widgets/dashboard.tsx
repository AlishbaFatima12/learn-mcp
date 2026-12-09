import { BarChart, Card, DataTable, KpiRow } from "./lib";
import { kpiItems, type Kpis } from "./kpi-card";
import { Message, money, mount, useToolData } from "./shared";

// The shape show_sales_dashboard returns in structuredContent. The model chose
// `panels` (from a fixed list, in display order); the server filled each one.
type Panel = "kpis" | "trend" | "top_products" | "top_customers" | "recent_orders" | "draft" | "imports" | "reports";
interface Summary {
  totals: { orders: number; units: number; revenue: number };
  rows: { month?: string; product?: string; customer?: string; revenue: number }[];
}
interface Dashboard {
  title: string | null;
  from: string | null;
  to: string | null;
  currency: string;
  panels: Panel[];
  data: {
    kpis?: Omit<Kpis, "currency">;
    trend?: Summary;
    top_products?: Summary;
    top_customers?: Summary;
    recent_orders?: { order_number: string; order_date: string; customer: string; total: number }[];
    draft?: { customerEmail: string | null; orderDate: string | null; items: { product: string; quantity: number }[] } | null;
    imports?: { importId: string; status: string; totalRows: number; rowsDone: number; rowsNotImported: number; rowsPending: number; started: string }[];
    reports?: { reportId: string; year: number; status: string; currentStep: string; revenue: number | null; started: string }[];
  };
}

const bars = (s: Summary, key: "month" | "product" | "customer") => s.rows.map((r) => ({ label: r[key] ?? "", value: r.revenue }));

function PanelView({ panel, d }: { panel: Panel; d: Dashboard }) {
  const c = d.currency;
  const x = d.data;
  switch (panel) {
    case "kpis":
      return x.kpis ? (
        <Card title="Key numbers" subtitle={`${x.kpis.period.from} to ${x.kpis.period.to}, vs ${x.kpis.previous.from} to ${x.kpis.previous.to}`}>
          <KpiRow items={kpiItems({ ...x.kpis, currency: c }, c)} />
        </Card>
      ) : null;
    case "trend":
      return x.trend ? (
        <Card title="Revenue by month">{x.trend.rows.length ? <BarChart rows={bars(x.trend, "month")} /> : <Message>No orders in this period.</Message>}</Card>
      ) : null;
    case "top_products":
      return x.top_products ? <Card title="Top products">{x.top_products.rows.length ? <BarChart rows={bars(x.top_products, "product")} /> : <Message>No sales.</Message>}</Card> : null;
    case "top_customers":
      return x.top_customers ? <Card title="Top customers">{x.top_customers.rows.length ? <BarChart rows={bars(x.top_customers, "customer")} /> : <Message>No sales.</Message>}</Card> : null;
    case "recent_orders":
      return x.recent_orders ? (
        <Card title="Latest orders">
          {x.recent_orders.length ? (
            <DataTable
              rows={x.recent_orders}
              rowKey={(o) => o.order_number}
              columns={[
                { label: "Order", value: (o) => o.order_number },
                { label: "Date", value: (o) => o.order_date },
                { label: "Customer", value: (o) => o.customer },
                { label: `Total (${c})`, value: (o) => Number(o.total).toFixed(2), num: true },
              ]}
            />
          ) : (
            <Message>No orders in this period.</Message>
          )}
        </Card>
      ) : null;
    case "draft":
      return (
        <Card title="My draft order" subtitle="Kept for you only, cleared after 24 hours untouched.">
          {x.draft ? (
            <>
              <p>Customer: {x.draft.customerEmail ?? "not set yet"}</p>
              <DataTable rows={x.draft.items} rowKey={(i) => i.product} columns={[{ label: "Product", value: (i) => i.product }, { label: "Quantity", value: (i) => i.quantity, num: true }]} />
            </>
          ) : (
            <Message>No draft order.</Message>
          )}
        </Card>
      );
    case "imports":
      return x.imports ? (
        <Card title="My imports">
          {x.imports.length ? (
            <DataTable
              rows={x.imports}
              rowKey={(i) => i.importId}
              columns={[
                { label: "Started", value: (i) => i.started },
                { label: "Status", value: (i) => i.status },
                { label: "Imported", value: (i) => `${i.rowsDone} of ${i.totalRows}`, num: true },
                { label: "Not imported", value: (i) => i.rowsNotImported, num: true },
                { label: "Pending", value: (i) => i.rowsPending, num: true },
              ]}
            />
          ) : (
            <Message>No imports.</Message>
          )}
        </Card>
      ) : null;
    case "reports":
      return x.reports ? (
        <Card title="Sales reports">
          {x.reports.length ? (
            <DataTable
              rows={x.reports}
              rowKey={(r) => r.reportId}
              columns={[
                { label: "Started", value: (r) => r.started },
                { label: "Year", value: (r) => r.year },
                { label: "Status", value: (r) => r.status.replace("_", " ") },
                { label: `Revenue (${c})`, value: (r) => (r.revenue === null ? "—" : money(c, r.revenue)), num: true },
              ]}
            />
          ) : (
            <Message>No reports yet.</Message>
          )}
        </Card>
      ) : null;
  }
}

function SalesDashboard() {
  const { data, error } = useToolData<Dashboard>("SalesDashboard");
  if (error) return <Message kind="error">{error}</Message>;
  if (!data) return <Message>Building your dashboard…</Message>;
  const period = data.from || data.to ? `${data.from ?? "start"} to ${data.to ?? "latest"}` : "all history";
  return (
    <div className="dashboard">
      <h1>{data.title ?? "Sales dashboard"}</h1>
      <p className="sub">Your company's data, {period}.</p>
      {data.panels.map((p) => (
        <PanelView key={p} panel={p} d={data} />
      ))}
    </div>
  );
}

mount(<SalesDashboard />);
