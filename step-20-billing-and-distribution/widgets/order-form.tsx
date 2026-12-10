import { useState } from "react";
import { Card, Field } from "./lib";
import { Message, callTool, money, mount, useToolData } from "./shared";

// The shape open_order_form returns in structuredContent.
interface Options {
  currency: string;
  customers: { name: string; email: string; city: string }[];
  products: { name: string; category: string; listPrice: number }[];
}
interface Created {
  orderNumber: string;
  customer: string;
  orderDate: string;
  total: number;
}
type Line = { product: string; quantity: number };

function OrderForm() {
  const { app, data, error } = useToolData<Options>("OrderForm");
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  if (error) return <Message kind="error">{error}</Message>;
  if (!data) return <Message>Loading the form…</Message>;
  if (data.customers.length === 0 || data.products.length === 0) {
    return <Message>Your company needs at least one customer and one product before an order can be entered.</Message>;
  }

  const price = (name: string) => data.products.find((p) => p.name === name)?.listPrice ?? 0;
  const chosen = lines.filter((l) => l.product);
  const duplicate = new Set(chosen.map((l) => l.product)).size !== chosen.length;
  const estimate = chosen.reduce((sum, l) => sum + price(l.product) * l.quantity, 0);
  const ready = customer !== "" && chosen.length > 0 && !duplicate && chosen.every((l) => l.quantity >= 1);
  const setLine = (i: number, change: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...change } : l)));

  // Pressing the button is the user's confirmation. create_order checks the
  // customer and products again, takes prices from the catalog itself, and
  // runs for the signed-in user's company only.
  async function submit() {
    setBusy(true);
    setProblem(null);
    try {
      const order = await callTool<Created>(app, "create_order", { customer_email: customer, items: chosen });
      setCreated(order);
      // Tell the model quietly, so it can refer to the new order later.
      await app
        ?.updateModelContext({ content: [{ type: "text", text: `The user created order ${order.orderNumber} for ${order.customer} in the order form.` }] })
        .catch(() => undefined); // not every host supports it; the order is created either way
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <p className="ok" role="status">
        Order {created.orderNumber} created for {created.customer} on {created.orderDate}: {money(data.currency, created.total)} before tax.
      </p>
    );
  }

  return (
    <Card title="New order">
    <form onSubmit={(e) => (e.preventDefault(), ready && submit())}>
      <Field label="Customer">
        <select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
          <option value="">Choose a customer…</option>
          {data.customers.map((c) => (
            <option key={c.email} value={c.email}>
              {c.name} ({c.city})
            </option>
          ))}
        </select>
      </Field>
      {lines.map((line, i) => (
        <div className="row" key={i}>
          <Field label="Product">
            <select value={line.product} onChange={(e) => setLine(i, { product: e.target.value })}>
              <option value="">Choose a product…</option>
              {data.products.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name} ({p.listPrice.toFixed(2)})
                </option>
              ))}
            </select>
          </Field>
          <Field label="Quantity">
            <input
              type="number"
              min={1}
              max={10000}
              value={line.quantity}
              onChange={(e) => setLine(i, { quantity: Math.max(1, Math.floor(Number(e.target.value) || 1)) })}
            />
          </Field>
          {lines.length > 1 && (
            <button type="button" className="link" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))} aria-label={`Remove line ${i + 1}`}>
              Remove
            </button>
          )}
        </div>
      ))}
      <div className="row">
        <button type="button" onClick={() => setLines((ls) => [...ls, { product: "", quantity: 1 }])} disabled={lines.length >= 20}>
          Add a product
        </button>
        <span className="sub">About {money(data.currency, estimate)} at list prices, before tax.</span>
      </div>
      {duplicate && <Message kind="error">Each product can appear once. Change the quantity instead.</Message>}
      {problem && <Message kind="error">{problem}</Message>}
      <div className="row">
        <button type="submit" className="primary" disabled={!ready || busy}>
          {busy ? "Creating…" : "Create order"}
        </button>
      </div>
    </form>
    </Card>
  );
}

mount(<OrderForm />);
