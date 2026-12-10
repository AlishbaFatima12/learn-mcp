import { BarChart, Card, KpiRow } from "./lib";
import { Message, money, mount, useToolData } from "./shared";

// The shape get_sales_summary returns in structuredContent.
interface Summary {
  groupBy: "month" | "product" | "customer";
  from?: string | null;
  to?: string | null;
  currency?: string;
  totals: { orders: number; units: number; revenue: number };
  rows: { month?: string; product?: string; customer?: string; orders: number; units: number; revenue: number }[];
  groupsInTotal: number;
}

function SalesChart() {
  const { data, error } = useToolData<Summary>("SalesChart");
  if (error) return <Message kind="error">{error}</Message>;
  if (!data) return <Message>Loading sales…</Message>;
  if (data.totals.orders === 0) return <Message>No orders in this period.</Message>;

  const currency = data.currency ?? "";
  const label = (r: Summary["rows"][number]) => r.month ?? r.product ?? r.customer ?? "";
  const period = data.from || data.to ? `${data.from ?? "start"} to ${data.to ?? "latest"}` : "all history";
  const shown = data.groupsInTotal > data.rows.length ? ` Top ${data.rows.length} of ${data.groupsInTotal}.` : "";

  return (
    <Card title={`Sales by ${data.groupBy}`} subtitle={`Revenue before tax, ${period}.${shown}`}>
      <KpiRow
        items={[
          { label: "Revenue", value: money(currency, data.totals.revenue) },
          { label: "Orders", value: String(data.totals.orders) },
          { label: "Units", value: String(data.totals.units) },
        ]}
      />
      <BarChart rows={data.rows.map((r) => ({ label: label(r), value: r.revenue }))} />
    </Card>
  );
}

mount(<SalesChart />);
