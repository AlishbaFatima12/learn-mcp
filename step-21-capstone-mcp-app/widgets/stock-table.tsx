import { useState } from "react";
import { Card, DataTable } from "./lib";
import { Message, callTool, money, mount, useToolData } from "./shared";
import type { StockRow } from "./types";

interface Page {
  currency: string;
  status: string;
  items: StockRow[];
  nextOffset: number | null;
}

const FILTERS = [
  ["all", "All"],
  ["low", "Low or out"],
  ["needs_reorder", "Needs reorder"],
] as const;

function StockTable() {
  const { app, data, setData, args, error } = useToolData<Page>("StockTable");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (error) return <Message kind="error">{error}</Message>;
  if (!data) return <Message>Loading stock…</Message>;

  // Every reload goes back through list_stock with the user's own sign-in.
  async function load(next: Record<string, unknown>, append: boolean) {
    setBusy(true);
    setProblem(null);
    try {
      const page = await callTool<Page>(app, "list_stock", next);
      setData(append && data ? { ...page, items: [...data.items, ...page.items] } : page);
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const low = data.items.filter((i) => i.status !== "ok").length;
  return (
    <Card title="Stock" subtitle={`${data.items.length} product(s) shown${low ? `, ${low} low or out of stock` : ""}. Values at cost.`}>
      <div className="row" role="group" aria-label="Filter">
        {FILTERS.map(([value, label]) => (
          <button key={value} type="button" className={data.status === value ? "primary" : undefined} disabled={busy} onClick={() => load({ ...args, status: value, offset: 0 }, false)}>
            {label}
          </button>
        ))}
      </div>
      {data.items.length === 0 ? (
        <Message>No products match.</Message>
      ) : (
        <DataTable
          rows={data.items}
          rowKey={(i) => i.sku}
          rowClass={(i) => (i.status === "ok" ? "" : "large")}
          columns={[
            { label: "SKU", value: (i) => i.sku },
            { label: "Product", value: (i) => (<>{i.name} <span className="sub">{i.category}</span></>) },
            { label: "On hand", value: (i) => `${i.onHand} ${i.unit}`, num: true },
            { label: "Reorder at", value: (i) => i.reorderPoint, num: true },
            { label: "On order", value: (i) => i.onOrder || "—", num: true },
            { label: "Value", value: (i) => money(data.currency, i.stockValue), num: true },
            { label: "Status", value: (i) => <span className={`pill ${i.status}`}>{i.status}</span> },
          ]}
        />
      )}
      {problem && <Message kind="error">{problem}</Message>}
      {data.nextOffset !== null && (
        <div className="row">
          <button type="button" onClick={() => load({ ...args, status: data.status, offset: data.nextOffset }, true)} disabled={busy}>
            {busy ? "Loading…" : "Show more"}
          </button>
        </div>
      )}
    </Card>
  );
}

mount(<StockTable />);
