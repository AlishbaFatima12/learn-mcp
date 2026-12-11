import { useState } from "react";
import { Card, DataTable } from "./lib";
import { Message, callTool, money, mount, useToolData } from "./shared";
import type { PurchaseOrder } from "./types";

const day = (iso: string | null) => (iso ? iso.slice(0, 16).replace("T", " ") : "");

/** The order's life as steps: done ones with their time, the rest greyed out. */
function Timeline({ po }: { po: PurchaseOrder }) {
  const closed = ["rejected", "cancelled", "expired"].includes(po.status);
  const steps: { label: string; done: boolean; when?: string }[] = [
    { label: "Raised", done: true, when: day(po.createdAt) },
    {
      label: po.status === "rejected" ? "Rejected" : po.decidedBy === "automatic" ? "Approved automatically (under the threshold)" : po.approvalRequired ? "Approved by a manager" : "Approved",
      done: Boolean(po.decidedAt) && po.status !== "cancelled",
      when: day(po.decidedAt),
    },
    { label: "Sent to the supplier", done: Boolean(po.sentAt), when: day(po.sentAt) },
    { label: `Delivery expected${po.expectedOn ? ` ${po.expectedOn}` : ""}${po.remindersSent ? ` — ${po.remindersSent} reminder(s) sent` : ""}`, done: Boolean(po.receivedAt) },
    { label: "Received into stock", done: Boolean(po.receivedAt), when: day(po.receivedAt) },
  ];
  return (
    <ol className="timeline">
      {steps.map((s) => (
        <li key={s.label} className={s.done ? undefined : "todo"}>
          {s.done ? "✓ " : "○ "}
          {s.label} {s.when ? <span className="sub">{s.when}</span> : null}
        </li>
      ))}
      {closed && <li className="bad">{po.status[0]!.toUpperCase() + po.status.slice(1)}{po.decisionNote ? `: ${po.decisionNote}` : ""}</li>}
    </ol>
  );
}

function PoCard() {
  const { app, data, setData, error } = useToolData<PurchaseOrder>("PoCard");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (error) return <Message kind="error">{error}</Message>;
  if (!data) return <Message>Loading the purchase order…</Message>;
  const po = data;

  async function run(tool: string, args: Record<string, unknown>) {
    setBusy(true);
    setProblem(null);
    try {
      if (tool !== "get_purchase_order") await callTool(app, tool, args);
      setData(await callTool<PurchaseOrder>(app, "get_purchase_order", { po_number: po.poNumber }));
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const status = po.overdue ? "overdue" : po.status;
  return (
    <Card
      title={`${po.poNumber} · ${po.supplier}`}
      subtitle={
        <>
          <span className={`pill ${status}`}>{status.replace("_", " ")}</span> {money(po.currency, po.total)} · lead time {po.leadTimeDays} day(s)
          {po.supplierPhone ? ` · ${po.supplierPhone}` : ""}
        </>
      }
    >
      <Timeline po={po} />
      <DataTable
        rows={po.lines}
        rowKey={(l) => String(l.lineNo)}
        columns={[
          { label: "SKU", value: (l) => l.sku },
          { label: "Product", value: (l) => l.name },
          { label: "Qty", value: (l) => `${l.quantity} ${l.unit}`, num: true },
          { label: "Unit cost", value: (l) => l.unitCost.toLocaleString("en"), num: true },
          { label: "Line total", value: (l) => l.lineTotal.toLocaleString("en"), num: true },
        ]}
      />
      {po.notes && <p className="sub">Notes: {po.notes}</p>}
      {problem && <Message kind="error">{problem}</Message>}
      <div className="row">
        <button type="button" onClick={() => run("get_purchase_order", {})} disabled={busy}>
          Refresh status
        </button>
        {po.status === "sent" && (
          <button type="button" className="primary" onClick={() => run("confirm_delivery", { po_number: po.poNumber })} disabled={busy}>
            {busy ? "Saving…" : "Confirm delivery received"}
          </button>
        )}
      </div>
      {po.status === "pending_approval" && <p className="sub">Waiting for a manager. Ask in the chat to approve or reject it (a manager confirms there).</p>}
    </Card>
  );
}

mount(<PoCard />);
