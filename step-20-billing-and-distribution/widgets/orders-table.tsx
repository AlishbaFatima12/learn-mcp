import { useState } from "react";
import { Card, DataTable } from "./lib";
import { Message, callTool, money, mount, useToolData } from "./shared";

// The shape list_orders returns in structuredContent.
interface Order {
  order_number: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
  large: boolean;
}
interface Page {
  currency: string;
  largeOrderThreshold: number;
  orders: Order[];
  nextCursor: string | null;
}
interface OrderDetail {
  items: { product: string; quantity: number; unit_price: number; line_total: number }[];
}

function OrdersTable() {
  const { app, data, setData, args, error } = useToolData<Page>("OrdersTable");
  const [open, setOpen] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, OrderDetail["items"]>>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (error) return <Message kind="error">{error}</Message>;
  if (!data) return <Message>Loading orders…</Message>;
  if (data.orders.length === 0) return <Message>No orders match these filters.</Message>;

  // Click an order: its lines come from get_order, through the host, as this user.
  async function toggle(orderNumber: string) {
    setProblem(null);
    if (open === orderNumber) return setOpen(null);
    setOpen(orderNumber);
    if (details[orderNumber]) return;
    try {
      const order = await callTool<OrderDetail>(app, "get_order", { order_number: orderNumber });
      setDetails((d) => ({ ...d, [orderNumber]: order.items }));
    } catch (e) {
      setProblem((e as Error).message);
    }
  }

  // Next page: the same filters the model used, plus the cursor.
  async function loadMore() {
    if (!data?.nextCursor) return;
    setBusy(true);
    setProblem(null);
    try {
      const next = await callTool<Page>(app, "list_orders", { ...args, cursor: data.nextCursor });
      setData({ ...next, orders: [...data.orders, ...next.orders] });
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Orders"
      subtitle={
        <>
          {data.orders.length} shown, newest first. Click an order to see its lines.
          {data.largeOrderThreshold > 0 && ` Highlighted: ${money(data.currency, data.largeOrderThreshold)} or more.`}
        </>
      }
    >
      <DataTable
        rows={data.orders}
        rowKey={(o) => o.order_number}
        rowClass={(o) => (o.large ? "large" : "")}
        open={open}
        onToggle={toggle}
        columns={[
          { label: "Order", value: (o) => o.order_number },
          { label: "Date", value: (o) => o.order_date },
          { label: "Customer", value: (o) => (<>{o.customer} <span className="sub">{o.city}</span></>) },
          { label: "Units", value: (o) => o.units, num: true },
          { label: `Total (${data.currency})`, value: (o) => o.total.toFixed(2), num: true },
        ]}
        detail={(o) =>
          details[o.order_number]
            ? details[o.order_number]!.map((i) => (
                <div key={i.product}>
                  {i.product}: {i.quantity} × {i.unit_price.toFixed(2)} = {i.line_total.toFixed(2)}
                </div>
              ))
            : "Loading lines…"
        }
      />
      {problem && <Message kind="error">{problem}</Message>}
      {data.nextCursor && (
        <div className="row">
          <button type="button" onClick={loadMore} disabled={busy}>
            {busy ? "Loading…" : "Show more orders"}
          </button>
        </div>
      )}
    </Card>
  );
}

mount(<OrdersTable />);
