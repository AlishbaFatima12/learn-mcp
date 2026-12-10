import { Card, KpiRow, type Kpi } from "./lib";
import { Message, money, mount, useToolData } from "./shared";

// The shape get_sales_kpis returns in structuredContent (src/dashboard.ts salesKpis).
export interface Kpis {
  currency: string;
  period: { from: string; to: string };
  previous: { from: string; to: string };
  revenue: number;
  orders: number;
  units: number;
  averageOrder: number;
  revenueChangePct: number | null;
  ordersChangePct: number | null;
  averageOrderChangePct: number | null;
  target: number | null;
  targetPct: number | null;
  projectedRevenue: number | null;
  topProduct: string | null;
  topCustomer: string | null;
}

/** The KPI tiles for one period: shared by the KPI card and the dashboard's kpis panel. */
export function kpiItems(k: Kpis, currency: string): Kpi[] {
  const items: Kpi[] = [
    { label: "Revenue", value: money(currency, k.revenue), change: k.revenueChangePct },
    { label: "Orders", value: String(k.orders), change: k.ordersChangePct },
    { label: "Average order", value: money(currency, k.averageOrder), change: k.averageOrderChangePct },
    { label: "Units", value: String(k.units) },
  ];
  if (k.target !== null) items.push({ label: "Target reached", value: `${k.targetPct}%`, hint: `of ${money(currency, k.target)}` });
  if (k.projectedRevenue !== null) items.push({ label: "Projected", value: money(currency, k.projectedRevenue), hint: "at this pace, by period end" });
  return items;
}

function KpiCard() {
  const { data, error } = useToolData<Kpis>("KpiCard");
  if (error) return <Message kind="error">{error}</Message>;
  if (!data) return <Message>Loading KPIs…</Message>;
  return (
    <Card title={`${data.period.from} to ${data.period.to}`} subtitle={`Compared with ${data.previous.from} to ${data.previous.to}. Revenue before tax.`}>
      <KpiRow items={kpiItems(data, data.currency)} />
      <p className="sub">
        Top product: {data.topProduct ?? "none"} · Top customer: {data.topCustomer ?? "none"}
      </p>
    </Card>
  );
}

// Only mount when this file is the page (the dashboard imports kpiItems from it).
if (document.title === "KPIs") mount(<KpiCard />);
