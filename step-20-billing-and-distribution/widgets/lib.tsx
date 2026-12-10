import { Fragment, type ReactNode } from "react";
import { money } from "./shared";

/**
 * Step 19: the widget library. Five kinds of part (KPI card, table, chart,
 * form field, report summary) plus the Card every section sits in. Every
 * widget is built from these, so they share props, spacing and the host's
 * theme (styles.css maps the host's CSS variables, light and dark).
 *
 * Text from the data (product, customer and city names, import reasons) is
 * written by people outside this conversation, so it is ALWAYS rendered as
 * React text, never as HTML: a name like <img onerror=…> shows as those
 * characters and runs nothing (book lesson 20.7). scripts/check-architecture.sh
 * fails any widget that sets raw HTML.
 */

/** One titled section. Every widget and every dashboard panel is a Card. */
export function Card({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children: ReactNode }) {
  return (
    <section className="card" aria-label={title}>
      <h2>{title}</h2>
      {subtitle ? <p className="sub">{subtitle}</p> : null}
      {children}
    </section>
  );
}

export interface Kpi {
  label: string;
  value: string;
  /** Change vs the period before, in percent; null when there is nothing to compare. */
  change?: number | null;
  hint?: string;
}

/** KPI card: big numbers in a row, each with its change. */
export function KpiRow({ items }: { items: Kpi[] }) {
  return (
    <div className="kpis">
      {items.map((k) => (
        <div className="kpi" key={k.label}>
          <span className="sub">{k.label}</span>
          <b>{k.value}</b>
          {k.change !== undefined && (
            <span className={k.change === null ? "sub" : k.change >= 0 ? "ok" : "bad"}>
              {k.change === null ? "no earlier data" : `${k.change >= 0 ? "▲" : "▼"} ${Math.abs(k.change)}%`}
            </span>
          )}
          {k.hint ? <span className="sub">{k.hint}</span> : null}
        </div>
      ))}
    </div>
  );
}

/** Chart: horizontal bars, no chart library (smaller payload; each bar is readable text). */
export function BarChart({ rows, format = (v) => v.toLocaleString("en", { maximumFractionDigits: 0 }) }: { rows: { label: string; value: number }[]; format?: (v: number) => string }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <div className="bars" role="list">
      {rows.map((r) => (
        <div className="bar" role="listitem" key={r.label} aria-label={`${r.label}: ${format(r.value)}`}>
          <span>{r.label}</span>
          <span className="track">
            <span className="fill" style={{ width: `${(r.value / max) * 100}%` }} />
          </span>
          <span className="value">{format(r.value)}</span>
        </div>
      ))}
    </div>
  );
}

export interface Column<T> {
  label: string;
  value: (row: T) => ReactNode;
  num?: boolean;
}

/** Table: typed columns, an optional click per row that opens a detail row under it. */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  rowClass,
  open,
  onToggle,
  detail,
}: {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  rowClass?: (row: T) => string;
  open?: string | null;
  onToggle?: (key: string) => void;
  detail?: (row: T) => ReactNode;
}) {
  return (
    <table>
      <thead>
        <tr>
          {columns.map((c) => (
            <th key={c.label} className={c.num ? "num" : undefined}>
              {c.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const key = rowKey(row);
          const clickable = Boolean(onToggle);
          return (
            <Fragment key={key}>
              <tr
                className={[clickable ? "order" : "", rowClass?.(row) ?? ""].join(" ").trim() || undefined}
                onClick={clickable ? () => onToggle!(key) : undefined}
                onKeyDown={clickable ? (e) => (e.key === "Enter" || e.key === " ") && onToggle!(key) : undefined}
                tabIndex={clickable ? 0 : undefined}
                aria-expanded={clickable ? open === key : undefined}
              >
                {columns.map((c) => (
                  <td key={c.label} className={c.num ? "num" : undefined}>
                    {c.value(row)}
                  </td>
                ))}
              </tr>
              {open === key && detail ? (
                <tr className="lines">
                  <td colSpan={columns.length}>{detail(row)}</td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

/** Form field: a label over its control. */
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label>
      {label}
      {children}
    </label>
  );
}

export interface ReportData {
  periodMonths: number;
  totals: { orders: number; units: number; revenue: number };
  months: { month: string; revenue: number }[];
  topProducts?: { product: string; revenue: number }[];
}

/** Report: a finished sales report's totals and its months. */
export function ReportSummary({ report, currency }: { report: ReportData; currency?: string }) {
  return (
    <>
      <KpiRow
        items={[
          { label: "Revenue", value: currency ? money(currency, report.totals.revenue) : report.totals.revenue.toLocaleString("en") },
          { label: "Orders", value: String(report.totals.orders) },
          { label: "Units", value: String(report.totals.units) },
        ]}
      />
      <BarChart rows={report.months.map((m) => ({ label: m.month, value: m.revenue }))} />
    </>
  );
}
