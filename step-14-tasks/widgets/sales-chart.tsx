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
  const max = Math.max(...data.rows.map((r) => r.revenue), 1);
  const label = (r: Summary["rows"][number]) => r.month ?? r.product ?? r.customer ?? "";
  const period = data.from || data.to ? `${data.from ?? "start"} to ${data.to ?? "latest"}` : "all history";
  const shown = data.groupsInTotal > data.rows.length ? ` Top ${data.rows.length} of ${data.groupsInTotal}.` : "";

  return (
    <div>
      <h2>Sales by {data.groupBy}</h2>
      <p className="sub">
        Revenue before tax, {period}.{shown}
      </p>
      <div className="totals">
        <div>
          <span className="sub">Revenue</span>
          <b>{money(currency, data.totals.revenue)}</b>
        </div>
        <div>
          <span className="sub">Orders</span>
          <b>{data.totals.orders}</b>
        </div>
        <div>
          <span className="sub">Units</span>
          <b>{data.totals.units}</b>
        </div>
      </div>
      {/* Plain bars, no chart library: smaller payload, and each bar is readable text for screen readers. */}
      <div className="bars" role="list">
        {data.rows.map((r) => (
          <div className="bar" role="listitem" key={label(r)} aria-label={`${label(r)}: ${money(currency, r.revenue)}`}>
            <span>{label(r)}</span>
            <span className="track">
              <span className="fill" style={{ width: `${(r.revenue / max) * 100}%`, display: "block" }} />
            </span>
            <span className="value">{r.revenue.toLocaleString("en", { maximumFractionDigits: 0 })}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

mount(<SalesChart />);
