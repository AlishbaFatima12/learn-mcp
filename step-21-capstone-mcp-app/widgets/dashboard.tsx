import { BarChart, Card, DataTable, KpiRow } from "./lib";
import { Message, money, mount, useToolData } from "./shared";
import type { OrderSummary, StockRow } from "./types";

interface Kpis {
  currency: string;
  products: number;
  stockValue: number;
  retailValue: number;
  lowStock: number;
  outOfStock: number;
  openOrders: number;
  awaitingApproval: number;
  overdueDeliveries: number;
  openOrderValue: number;
  salesThisMonth: number;
  grossMarginThisMonth: number;
  receivedThisMonth: number;
  valueByCategory: { label: string; value: number }[];
  needsAttention: StockRow[];
  openOrderList: OrderSummary[];
}

function Dashboard() {
  const { data, error } = useToolData<Kpis>("InventoryDashboard");
  if (error) return <Message kind="error">{error}</Message>;
  if (!data) return <Message>Loading the dashboard…</Message>;
  const m = (n: number) => money(data.currency, n);
  return (
    <div className="dashboard">
      <h1>Inventory and purchasing</h1>
      <Card title="Stock">
        <KpiRow
          items={[
            { label: "Stock value (cost)", value: m(data.stockValue), hint: `${m(data.retailValue)} at sale prices` },
            { label: "Products", value: String(data.products) },
            { label: "Low stock", value: String(data.lowStock) },
            { label: "Out of stock", value: String(data.outOfStock) },
          ]}
        />
      </Card>
      <Card title="Purchasing">
        <KpiRow
          items={[
            { label: "Open orders", value: String(data.openOrders), hint: m(data.openOrderValue) },
            { label: "Awaiting approval", value: String(data.awaitingApproval) },
            { label: "Overdue deliveries", value: String(data.overdueDeliveries) },
          ]}
        />
      </Card>
      <Card title="This month">
        <KpiRow
          items={[
            { label: "Sales", value: m(data.salesThisMonth), hint: "at current sale prices" },
            { label: "Gross margin", value: m(data.grossMarginThisMonth) },
            { label: "Goods received", value: m(data.receivedThisMonth) },
          ]}
        />
      </Card>
      <Card title="Stock value by category">
        <BarChart rows={data.valueByCategory} />
      </Card>
      <Card title="Needs attention">
        {data.needsAttention.length === 0 ? (
          <Message>Every product is above its reorder point.</Message>
        ) : (
          <DataTable
            rows={data.needsAttention}
            rowKey={(i) => i.sku}
            columns={[
              { label: "Product", value: (i) => (<>{i.name} <span className="sub">{i.sku}</span></>) },
              { label: "On hand", value: (i) => i.onHand, num: true },
              { label: "Reorder at", value: (i) => i.reorderPoint, num: true },
              { label: "On order", value: (i) => i.onOrder || "—", num: true },
              { label: "Status", value: (i) => <span className={`pill ${i.status}`}>{i.status}</span> },
            ]}
          />
        )}
      </Card>
      <Card title="Open purchase orders">
        {data.openOrderList.length === 0 ? (
          <Message>No open purchase orders.</Message>
        ) : (
          <DataTable
            rows={data.openOrderList}
            rowKey={(o) => o.poNumber}
            columns={[
              { label: "PO", value: (o) => o.poNumber },
              { label: "Supplier", value: (o) => o.supplier },
              { label: "Status", value: (o) => <span className={`pill ${o.overdue ? "overdue" : o.status}`}>{o.overdue ? "overdue" : o.status.replace("_", " ")}</span> },
              { label: "Expected", value: (o) => o.expectedOn ?? "—" },
              { label: "Total", value: (o) => m(o.total), num: true },
            ]}
          />
        )}
      </Card>
    </div>
  );
}

mount(<Dashboard />);
