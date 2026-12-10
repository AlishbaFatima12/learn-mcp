import type { Client } from "pg";
import { listOrders, salesSummary } from "./orders";
import { readPlaybook } from "./playbook";

/**
 * Step 19: the intent-driven dashboard (book lesson 20.10, "approved parts").
 * The model never writes a screen. It picks panels from this fixed list and
 * the server fills each one from the store that holds that piece:
 *
 *   kpis, trend, top_products, top_customers, recent_orders   Neon (sales tables)
 *   imports                                                    Neon (rows the import queue's consumer wrote)
 *   reports                                                    Neon (runs the report Workflow wrote)
 *   draft                                                      the user's own Durable Object (server.ts adds it)
 *
 * Every query here runs inside withTenantDb (row-level security on) AND
 * filters by the company itself, and every panel is small: totals and top-N
 * rows, never every order (book lesson 20.8: send what the screen needs).
 */
export const PANELS = ["kpis", "trend", "top_products", "top_customers", "recent_orders", "draft", "imports", "reports"] as const;
export type Panel = (typeof PANELS)[number];

/** Rows a list panel shows: a dashboard is a glance, the full lists have their own tools. */
export const PANEL_ROWS = 5;

export interface Period {
  from: string;
  to: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The period of the same length that ends the day before `from`. */
export function previousPeriod({ from, to }: Period): Period {
  const days = Math.round((day(to) - day(from)) / DAY_MS) + 1;
  return { from: iso(day(from) - days * DAY_MS), to: iso(day(from) - DAY_MS) };
}

/** Calendar months a period touches (a target is per month). */
export function monthsIn({ from, to }: Period): number {
  const a = new Date(day(from));
  const b = new Date(day(to));
  return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth()) + 1;
}

const change = (now: number, before: number) => (before === 0 ? null : Math.round(((now - before) / before) * 1000) / 10);

/**
 * Headline numbers for a period, compared with the period just before it,
 * plus the company's own monthly target (from its playbook) and, while the
 * period is still running, a straight-line projection to its end.
 */
export async function salesKpis(db: Client, orgId: string, period: Period, today = iso(Date.now())) {
  const prev = previousPeriod(period);
  const [current, before, product, customer, playbook] = [
    await salesSummary(db, orgId, { groupBy: "month", ...period, limit: 1 }),
    await salesSummary(db, orgId, { groupBy: "month", ...prev, limit: 1 }),
    await salesSummary(db, orgId, { groupBy: "product", ...period, limit: 1 }),
    await salesSummary(db, orgId, { groupBy: "customer", ...period, limit: 1 }),
    await readPlaybook(db, orgId),
  ];
  const t = current.totals;
  const p = before.totals;
  const avg = (x: { orders: number; revenue: number }) => (x.orders === 0 ? 0 : Math.round((x.revenue / x.orders) * 100) / 100);
  const target = playbook.monthlyRevenueTarget === null ? null : playbook.monthlyRevenueTarget * monthsIn(period);
  // Only for a period that has started and not ended yet: revenue so far ÷ days so far × days in the period.
  let projectedRevenue: number | null = null;
  if (today >= period.from && today < period.to) {
    const elapsed = Math.round((day(today) - day(period.from)) / DAY_MS) + 1;
    const total = Math.round((day(period.to) - day(period.from)) / DAY_MS) + 1;
    projectedRevenue = Math.round((t.revenue / elapsed) * total * 100) / 100;
  }
  return {
    period,
    previous: prev,
    revenue: t.revenue,
    orders: t.orders,
    units: t.units,
    averageOrder: avg(t),
    previousRevenue: p.revenue,
    previousOrders: p.orders,
    revenueChangePct: change(t.revenue, p.revenue),
    ordersChangePct: change(t.orders, p.orders),
    averageOrderChangePct: change(avg(t), avg(p)),
    target,
    targetPct: target ? Math.round((t.revenue / target) * 1000) / 10 : null,
    projectedRevenue,
    topProduct: (product.rows[0]?.product as string | undefined) ?? null,
    topCustomer: (customer.rows[0]?.customer as string | undefined) ?? null,
  };
}
export type Kpis = Awaited<ReturnType<typeof salesKpis>>;

/** The company's latest report runs (any member may check a company report, step 13). */
async function recentReports(db: Client, orgId: string) {
  const { rows } = await db.query(
    `SELECT report_id AS "reportId", year, status, current_step AS "currentStep",
            (report -> 'totals' ->> 'revenue')::float8 AS revenue,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS started
     FROM sales_reports WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [orgId, PANEL_ROWS],
  );
  return rows as { reportId: string; year: number; status: string; currentStep: string; revenue: number | null; started: string }[];
}

/** This user's latest imports, as get_import_status scopes them (the starter's own). */
async function recentImports(db: Client, orgId: string, userId: string) {
  const { rows } = await db.query(
    `SELECT i.import_id AS "importId", i.status, i.total_rows AS "totalRows",
            count(r.*) FILTER (WHERE r.outcome = 'done')::int AS "rowsDone",
            count(r.*) FILTER (WHERE r.outcome <> 'done')::int AS "rowsNotImported",
            to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS started
     FROM imports i
     LEFT JOIN import_rows r ON r.org_id = i.org_id AND r.import_id = i.import_id
     WHERE i.org_id = $1 AND i.started_by = $2
     GROUP BY i.org_id, i.import_id ORDER BY i.created_at DESC LIMIT $3`,
    [orgId, userId, PANEL_ROWS],
  );
  return (rows as { importId: string; status: string; totalRows: number; rowsDone: number; rowsNotImported: number; started: string }[]).map((r) => ({
    ...r,
    rowsPending: Math.max(0, r.totalRows - r.rowsDone - r.rowsNotImported),
  }));
}

/**
 * Every Neon-backed panel the model asked for, in one transaction. The draft
 * panel is not here: it lives in the user's Durable Object, never in Neon.
 */
export async function dashboardPanels(db: Client, orgId: string, userId: string, panels: readonly Panel[], period: Partial<Period>) {
  const range = { from: period.from, to: period.to };
  const out: Partial<Record<Panel, unknown>> = {};
  for (const panel of panels) {
    if (panel === "kpis") {
      // KPIs compare with the period before, so they need both ends; without a
      // period they cover the last 30 days up to the latest order.
      const to = period.to ?? ((await db.query("SELECT to_char(max(order_date), 'YYYY-MM-DD') AS d FROM orders WHERE org_id = $1", [orgId])).rows[0]?.d as string | null) ?? iso(Date.now());
      const from = period.from ?? iso(day(to) - 29 * DAY_MS);
      out.kpis = await salesKpis(db, orgId, { from, to });
    } else if (panel === "trend") {
      out.trend = await salesSummary(db, orgId, { groupBy: "month", ...range, limit: 1 });
    } else if (panel === "top_products") {
      out.top_products = await salesSummary(db, orgId, { groupBy: "product", ...range, limit: PANEL_ROWS });
    } else if (panel === "top_customers") {
      out.top_customers = await salesSummary(db, orgId, { groupBy: "customer", ...range, limit: PANEL_ROWS });
    } else if (panel === "recent_orders") {
      out.recent_orders = (await listOrders(db, orgId, { ...range, limit: PANEL_ROWS })).orders;
    } else if (panel === "imports") {
      out.imports = await recentImports(db, orgId, userId);
    } else if (panel === "reports") {
      out.reports = await recentReports(db, orgId);
    }
  }
  return out;
}
