import { useEffect, useMemo, useState } from "react";
import { Card, DataTable, Field } from "./lib";
import { Message, callTool, money, mount, useToolData } from "./shared";
import type { PurchaseOrder } from "./types";

interface Suggestion {
  sku: string;
  name: string;
  supplier: string | null;
  onHand: number;
  onOrder: number;
  reorderPoint: number;
  suggestedQty: number;
  unitCost: number;
}
interface FormData {
  currency: string;
  approvalThreshold: number;
  suggestions: Suggestion[];
  suppliers: { name: string; leadTimeDays: number }[];
  products: { sku: string; name: string; supplier: string | null; unitCost: number; onHand: number }[];
}

function ReorderForm() {
  const { app, data, error } = useToolData<FormData>("ReorderForm");
  const [supplier, setSupplier] = useState("");
  const [qty, setQty] = useState<Record<string, number>>({});
  const [extra, setExtra] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<PurchaseOrder | null>(null);

  // Start with the supplier that has the most to reorder, and the suggested quantities.
  useEffect(() => {
    if (!data) return;
    const counts = new Map<string, number>();
    for (const s of data.suggestions) if (s.supplier) counts.set(s.supplier, (counts.get(s.supplier) ?? 0) + 1);
    setSupplier([...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? data.suppliers[0]?.name ?? "");
    setQty(Object.fromEntries(data.suggestions.map((s) => [s.sku, s.suggestedQty])));
  }, [data]);

  const rows = useMemo(() => {
    if (!data) return [];
    const suggested = data.suggestions.filter((s) => s.supplier === supplier);
    const added = data.products.filter((p) => p.sku in qty && !suggested.some((s) => s.sku === p.sku) && p.supplier === supplier);
    return [...suggested, ...added.map((p) => ({ sku: p.sku, name: p.name, supplier: p.supplier, onHand: p.onHand, onOrder: 0, reorderPoint: 0, suggestedQty: 0, unitCost: p.unitCost }))];
  }, [data, supplier, qty]);

  if (error) return <Message kind="error">{error}</Message>;
  if (!data) return <Message>Loading the reorder form…</Message>;
  if (created) {
    return (
      <Card title={`Raised ${created.poNumber}`} subtitle={`${created.supplier} · ${money(created.currency, created.total)} · ${created.status.replace("_", " ")}`}>
        <p>{created.approvalRequired ? "It waits for a manager's approval." : "Under the approval threshold: it is approved and sent automatically."} Ask for the purchase order to follow it.</p>
      </Card>
    );
  }

  const lines = rows.filter((r) => (qty[r.sku] ?? 0) > 0);
  const total = lines.reduce((s, r) => s + (qty[r.sku] ?? 0) * r.unitCost, 0);
  const others = data.products.filter((p) => p.supplier === supplier && !rows.some((r) => r.sku === p.sku));

  async function submit() {
    setBusy(true);
    setProblem(null);
    try {
      // The same tool the model would call, with the user's own sign-in.
      const po = await callTool<PurchaseOrder>(app, "create_purchase_order", {
        supplier,
        lines: lines.map((r) => ({ sku: r.sku, quantity: qty[r.sku] })),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      });
      setCreated(po);
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Reorder"
      subtitle={data.suggestions.length ? `${data.suggestions.length} product(s) are at or below their reorder point and not yet on order.` : "Nothing is below its reorder point right now; you can still order below."}
    >
      <div className="row">
        <Field label="Supplier">
          <select value={supplier} onChange={(e) => setSupplier(e.target.value)}>
            {data.suppliers.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name} ({data.suggestions.filter((x) => x.supplier === s.name).length} to reorder, {s.leadTimeDays} days)
              </option>
            ))}
          </select>
        </Field>
        {others.length > 0 && (
          <Field label="Add a product">
            <select value={extra} onChange={(e) => { setExtra(""); setQty((q) => ({ ...q, [e.target.value]: 1 })); }}>
              <option value="">Choose…</option>
              {others.map((p) => (
                <option key={p.sku} value={p.sku}>{p.sku} {p.name}</option>
              ))}
            </select>
          </Field>
        )}
      </div>
      {rows.length === 0 ? (
        <Message>Nothing from this supplier needs reordering. Add a product above to order anyway.</Message>
      ) : (
        <DataTable
          rows={rows}
          rowKey={(r) => r.sku}
          columns={[
            { label: "Product", value: (r) => (<>{r.name} <span className="sub">{r.sku}</span></>) },
            { label: "On hand", value: (r) => r.onHand, num: true },
            { label: "Reorder at", value: (r) => r.reorderPoint || "—", num: true },
            {
              label: "Order qty",
              num: true,
              value: (r) => (
                <input className="qty" type="number" min={0} max={100000} aria-label={`Quantity of ${r.sku}`} value={qty[r.sku] ?? 0} onChange={(e) => setQty((q) => ({ ...q, [r.sku]: Math.max(0, Math.floor(Number(e.target.value) || 0)) }))} />
              ),
            },
            { label: "Cost", value: (r) => money(data.currency, (qty[r.sku] ?? 0) * r.unitCost), num: true },
          ]}
        />
      )}
      <div className="row">
        <Field label="Notes for the order (optional)">
          <input value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </div>
      <p className="sub">
        Total {money(data.currency, total)}.{" "}
        {data.approvalThreshold === 0 || total >= data.approvalThreshold ? "A manager must approve it." : "Under the approval threshold: approved automatically."}
      </p>
      {problem && <Message kind="error">{problem}</Message>}
      <div className="row">
        <button type="button" className="primary" disabled={busy || lines.length === 0 || !supplier} onClick={submit}>
          {busy ? "Raising…" : `Raise purchase order (${lines.length} line(s))`}
        </button>
      </div>
    </Card>
  );
}

mount(<ReorderForm />);
