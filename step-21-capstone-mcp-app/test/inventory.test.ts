import { describe, expect, it } from "vitest";
import { callConfirmed, callMcp, callTool } from "./helpers";
import { addStaff, asOwner, freshOrgId, makeCompany, onHand } from "./tenants";
import { raiseOrder } from "./workflow";

/**
 * The inventory core: stock, suppliers and purchase orders, through the real
 * tools, under row-level security, against a real Neon database. Every test
 * makes its own company (test/tenants.ts makeCompany), so the numbers below
 * are exact: TP-100 has 20 on hand (reorder at 5) and 10 on the sent order
 * PO-1001, TI-200 has 1 (reorder at 2, so low), TB-300 has none (out).
 */

const text = (r: any) => (r.content?.[0]?.text ?? "") as string;
const bySku = (items: any[]) => Object.fromEntries(items.map((i) => [i.sku, i]));

describe("the stock table (list_stock)", () => {
  it("lists every product with on hand, on order, value and status", async () => {
    const co = await makeCompany(freshOrgId("stock"));
    const r = await callTool(co.token, "list_stock");
    expect(r.isError).toBeFalsy();
    const items = bySku(r.structuredContent.items);
    expect(Object.keys(items).sort()).toEqual(["TB-300", "TI-200", "TP-100"]);
    expect(items["TP-100"]).toMatchObject({ onHand: 20, onOrder: 10, reorderPoint: 5, stockValue: 2000, status: "ok", supplier: co.supplier });
    expect(items["TI-200"]).toMatchObject({ onHand: 1, status: "low" });
    expect(items["TB-300"]).toMatchObject({ onHand: 0, status: "out" });
    expect(r.structuredContent).toMatchObject({ currency: "PKR", nextOffset: null });
    // The text is the same facts for clients without screens, fenced as data.
    expect(text(r)).toContain("<untrusted-data>");
    expect(text(r)).toMatch(/TI-200 Test Inverter: 1 pcs on hand \(reorder at 2\) \[low\]/);
  });

  it("filters by status, search and category", async () => {
    const co = await makeCompany(freshOrgId("stock-filter"));
    const skus = async (args: Record<string, unknown>) => (await callTool(co.token, "list_stock", args)).structuredContent.items.map((i: any) => i.sku).sort();
    expect(await skus({ status: "low" })).toEqual(["TB-300", "TI-200"]);
    expect(await skus({ status: "out" })).toEqual(["TB-300"]);
    expect(await skus({ status: "needs_reorder" })).toEqual(["TB-300", "TI-200"]);
    expect(await skus({ search: "inverter" })).toEqual(["TI-200"]);
    expect(await skus({ search: "tp-1" })).toEqual(["TP-100"]);
    expect(await skus({ category: "batteries" })).toEqual([]);
    const none = await callTool(co.token, "list_stock", { search: "nothing-like-this" });
    expect(none.isError).toBeFalsy();
    expect(text(none)).toContain("No products match these filters.");
  });

  it("rejects a bad filter with a clear input error, not a crash", async () => {
    const co = await makeCompany(freshOrgId("stock-bad"));
    const r = await callTool(co.token, "list_stock", { status: "everything" });
    expect(r.isError).toBe(true);
  });
});

describe("one product (get_product)", () => {
  it("shows its movements and open orders; an unknown SKU is a recoverable error", async () => {
    const co = await makeCompany(freshOrgId("product"));
    const r = await callTool(co.token, "get_product", { sku: "tp-100" });
    expect(r.structuredContent).toMatchObject({ sku: "TP-100", onHand: 20, openOrders: [{ poNumber: "PO-1001", status: "sent", quantity: 10 }] });
    expect(r.structuredContent.movements).toEqual([expect.objectContaining({ kind: "opening", quantity: 20 })]);
    const missing = await callTool(co.token, "get_product", { sku: "NOPE-1" });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toBe("No product with SKU NOPE-1 in your company. Use list_stock to find the SKU.");
  });
});

describe("recording stock (record_stock_movement)", () => {
  it("a sale takes stock down, a return puts it back, both by staff", async () => {
    const co = await makeCompany(freshOrgId("move"));
    const staff = await addStaff(co.orgId);
    const sale = await callTool(staff.token, "record_stock_movement", { sku: "TP-100", kind: "sale", quantity: 4, note: "walk-in customer" });
    expect(sale.structuredContent).toMatchObject({ sku: "TP-100", kind: "sale", quantity: -4, before: 20, after: 16, becameLow: false });
    const back = await callTool(staff.token, "record_stock_movement", { sku: "TP-100", kind: "return", quantity: 1 });
    expect(back.structuredContent).toMatchObject({ before: 16, after: 17 });
    expect(await onHand(co.orgId, "TP-100")).toBe(17);
  });

  it("never lets stock go below zero: the sale is refused and nothing is written", async () => {
    const co = await makeCompany(freshOrgId("negative"));
    const r = await callTool(co.token, "record_stock_movement", { sku: "TI-200", kind: "sale", quantity: 2 });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/^Only 1 pcs of Test Inverter \(TI-200\) are in stock, so a sale of 2 can't be recorded\. Nothing was changed\./);
    expect(await onHand(co.orgId, "TI-200")).toBe(1);
    // And the database refuses a wrong sign even if the code didn't.
    await expect(
      asOwner((db) => db.query("INSERT INTO stock_movements (org_id, product_id, quantity, kind, created_by) SELECT org_id, product_id, 5, 'sale', 'x' FROM products WHERE org_id = $1 AND sku = 'TP-100'", [co.orgId])),
    ).rejects.toThrow(/check constraint/);
  });

  it("two sales of the same item at the same moment: one wins, stock never goes negative", async () => {
    const co = await makeCompany(freshOrgId("race"));
    const results = await Promise.all([1, 2].map(() => callTool(co.token, "record_stock_movement", { sku: "TP-100", kind: "sale", quantity: 15 })));
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(results.filter((r) => r.isError)).toHaveLength(1);
    expect(await onHand(co.orgId, "TP-100")).toBe(5);
  });

  it("refuses supplier deliveries here and points to confirm_delivery", async () => {
    const co = await makeCompany(freshOrgId("receipt-kind"));
    const r = await callTool(co.token, "record_stock_movement", { sku: "TP-100", kind: "receipt", quantity: 5 });
    expect(r.isError).toBe(true);
    expect(await onHand(co.orgId, "TP-100")).toBe(20);
  });

  it("flags the sale that crosses the reorder point (becameLow), once", async () => {
    const co = await makeCompany(freshOrgId("low"));
    const first = await callTool(co.token, "record_stock_movement", { sku: "TP-100", kind: "sale", quantity: 15 });
    expect(first.structuredContent).toMatchObject({ after: 5, becameLow: true });
    expect(text(first)).toMatch(/at or below the reorder point \(5\)/);
    const second = await callTool(co.token, "record_stock_movement", { sku: "TP-100", kind: "sale", quantity: 1 });
    expect(second.structuredContent).toMatchObject({ after: 4, becameLow: false });
  });
});

describe("manager-only stock changes", () => {
  it("record_stock_count: staff refused; a manager confirms, then stock is set to the count", async () => {
    const co = await makeCompany(freshOrgId("count"));
    const staff = await addStaff(co.orgId);
    const refused = await callConfirmed(staff.token, "record_stock_count", { sku: "TP-100", counted: 18 });
    expect(text(refused)).toMatch(/^Forbidden \(403\): only managers can/);
    // First call: a confirmation, nothing changed yet.
    const ask = await callTool(co.token, "record_stock_count", { sku: "TP-100", counted: 18 });
    expect(ask.structuredContent).toMatchObject({ confirmationRequired: true });
    expect(await onHand(co.orgId, "TP-100")).toBe(20);
    const done = await callConfirmed(co.token, "record_stock_count", { sku: "TP-100", counted: 18, note: "shelf count" });
    expect(done.structuredContent).toMatchObject({ kind: "count", quantity: -2, before: 20, after: 18 });
    expect(await onHand(co.orgId, "TP-100")).toBe(18);
  });

  it("set_reorder_level: staff refused; a manager changes it and the status follows", async () => {
    const co = await makeCompany(freshOrgId("level"));
    const staff = await addStaff(co.orgId);
    expect(text(await callTool(staff.token, "set_reorder_level", { sku: "TP-100", reorder_point: 25 }))).toMatch(/^Forbidden \(403\)/);
    const r = await callTool(co.token, "set_reorder_level", { sku: "TP-100", reorder_point: 25 });
    expect(r.structuredContent).toEqual({ sku: "TP-100", name: "Test Panel", reorderPoint: 25, reorderQty: 10 });
    const stock = bySku((await callTool(co.token, "list_stock")).structuredContent.items);
    expect(stock["TP-100"].status).toBe("low");
    expect((await callTool(co.token, "set_reorder_level", { sku: "TP-100" })).isError).toBe(true);
  });
});

describe("suppliers", () => {
  it("list_suppliers shows contact, lead time, products and open orders", async () => {
    const co = await makeCompany(freshOrgId("suppliers"));
    const r = await callTool(co.token, "list_suppliers");
    expect(r.structuredContent.suppliers).toEqual([
      expect.objectContaining({ name: co.supplier, leadTimeDays: 3, products: 3, openOrders: 1, notes: `${co.orgId} supplier notes` }),
    ]);
  });

  it("save_supplier adds, then updates only the fields given; staff are refused", async () => {
    const co = await makeCompany(freshOrgId("save-supplier"));
    const staff = await addStaff(co.orgId);
    expect(text(await callTool(staff.token, "save_supplier", { name: "New Co" }))).toMatch(/^Forbidden \(403\)/);
    expect((await callTool(co.token, "save_supplier", { name: "New Co", city: "Karachi", lead_time_days: 10 })).structuredContent).toEqual({ name: "New Co", created: true });
    expect((await callTool(co.token, "save_supplier", { name: "New Co", phone: "021-1234567" })).structuredContent).toEqual({ name: "New Co", created: false });
    const saved = (await callTool(co.token, "list_suppliers", { search: "new" })).structuredContent.suppliers[0];
    expect(saved).toMatchObject({ name: "New Co", city: "Karachi", phone: "021-1234567", leadTimeDays: 10 });
    expect((await callTool(co.token, "save_supplier", { name: "Bad", email: "not-an-email" })).isError).toBe(true);
  });
});

describe("the reorder form and purchase orders", () => {
  it("open_reorder_form suggests what is low and not already on order, with a quantity", async () => {
    const co = await makeCompany(freshOrgId("reorder"));
    const r = await callTool(co.token, "open_reorder_form");
    const s = bySku(r.structuredContent.suggestions);
    expect(Object.keys(s).sort()).toEqual(["TB-300", "TI-200"]);
    // TI-200: 1 on hand, reorder at 2, in fours -> 4. TB-300: none, reorder at 1, in twos -> 2.
    expect(s["TI-200"]).toMatchObject({ suggestedQty: 4, supplier: co.supplier });
    expect(s["TB-300"]).toMatchObject({ suggestedQty: 2 });
    expect(r.structuredContent.suppliers).toEqual([{ name: co.supplier, leadTimeDays: 3 }]);
  });

  it("create_purchase_order numbers per company, totals the lines, waits for approval and starts its run", async () => {
    const co = await makeCompany(freshOrgId("po"));
    const staff = await addStaff(co.orgId);
    const run = await raiseOrder(staff.token, { supplier: co.supplier.toUpperCase(), lines: [{ sku: "ti-200", quantity: 4 }, { sku: "TB-300", quantity: 2, unit_cost: 450 }], notes: "deliver to shop" });
    try {
      expect(run.result.isError).toBeFalsy();
      expect(run.result.structuredContent).toMatchObject({ poNumber: "PO-1002", status: "pending_approval", total: 4900, approvalRequired: true, started: true });
      expect(run.result.structuredContent.lines).toEqual([
        expect.objectContaining({ sku: "TI-200", quantity: 4, unitCost: 1000, lineTotal: 4000 }),
        expect.objectContaining({ sku: "TB-300", quantity: 2, unitCost: 450, lineTotal: 900 }),
      ]);
      expect(text(run.result)).toMatch(/needs a manager's approval/);
      await run.instance.waitForStepResult({ name: "check the order" });
      // Now on order: the reorder form no longer suggests them.
      expect((await callTool(co.token, "open_reorder_form")).structuredContent.suggestions).toEqual([]);
    } finally {
      await run.dispose();
    }
  });

  it("refuses an unknown supplier, an unknown SKU and a repeated SKU, creating nothing", async () => {
    const co = await makeCompany(freshOrgId("po-bad"));
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ supplier: "Nobody", lines: [{ sku: "TP-100", quantity: 1 }] }, /No supplier called "Nobody"/],
      [{ supplier: co.supplier, lines: [{ sku: "XX-1", quantity: 1 }] }, /No product with SKU XX-1 in your company.*Nothing was created\./],
      [{ supplier: co.supplier, lines: [{ sku: "TP-100", quantity: 1 }, { sku: "tp-100", quantity: 2 }] }, /TP-100 appears twice/],
    ];
    for (const [args, message] of cases) {
      const r = await callTool(co.token, "create_purchase_order", args);
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(message);
    }
    expect((await callTool(co.token, "create_purchase_order", { supplier: co.supplier, lines: [] })).isError).toBe(true);
    const orders = await asOwner((db) => db.query("SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1", [co.orgId]));
    expect(orders.rows[0].n).toBe(1);
  });

  it("two orders at the same moment get different numbers", async () => {
    const co = await makeCompany(freshOrgId("po-race"));
    const both = await Promise.all([1, 2].map(() => callTool(co.token, "create_purchase_order", { supplier: co.supplier, lines: [{ sku: "TP-100", quantity: 1 }] })));
    expect(both.map((r) => r.structuredContent.poNumber).sort()).toEqual(["PO-1002", "PO-1003"]);
  });

  it("list_purchase_orders and get_purchase_order show the card; a missing or malformed number is a clear error", async () => {
    const co = await makeCompany(freshOrgId("po-read"));
    const list = await callTool(co.token, "list_purchase_orders", { status: "open" });
    expect(list.structuredContent.orders).toEqual([expect.objectContaining({ poNumber: "PO-1001", status: "sent", total: 1000, overdue: false })]);
    const card = await callTool(co.token, "get_purchase_order", { po_number: "po1001" });
    expect(card.structuredContent).toMatchObject({ poNumber: "PO-1001", supplier: co.supplier, status: "sent", total: 1000, currency: "PKR", notes: `${co.orgId} order notes` });
    expect(text(await callTool(co.token, "get_purchase_order", { po_number: "PO-9999" }))).toMatch(/^No purchase order PO-9999 in your company/);
    expect(text(await callTool(co.token, "get_purchase_order", { po_number: "hello" }))).toMatch(/isn't a purchase order number/);
  });
});

describe("deliveries (confirm_delivery)", () => {
  it("books every line into stock and marks the order received; confirming twice adds nothing", async () => {
    const co = await makeCompany(freshOrgId("deliver"));
    const staff = await addStaff(co.orgId);
    const r = await callTool(staff.token, "confirm_delivery", { po_number: "PO-1001", note: "2 boxes" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ poNumber: "PO-1001", lines: [{ sku: "TP-100", quantity: 10 }] });
    expect(await onHand(co.orgId, "TP-100")).toBe(30);
    const again = await callTool(staff.token, "confirm_delivery", { po_number: "PO-1001" });
    expect(text(again)).toMatch(/was already received; its stock was added then\. Nothing was changed\./);
    expect(await onHand(co.orgId, "TP-100")).toBe(30);
    const card = await callTool(co.token, "get_purchase_order", { po_number: "PO-1001" });
    expect(card.structuredContent).toMatchObject({ status: "received", receivedAt: expect.any(String) });
  });

  it("two people confirming the same delivery at once add the stock once", async () => {
    const co = await makeCompany(freshOrgId("deliver-race"));
    const both = await Promise.all([1, 2].map(() => callTool(co.token, "confirm_delivery", { po_number: "PO-1001" })));
    expect(both.filter((r) => !r.isError)).toHaveLength(1);
    expect(await onHand(co.orgId, "TP-100")).toBe(30);
  });

  it("refuses an order that hasn't been sent", async () => {
    const co = await makeCompany(freshOrgId("deliver-early"));
    const created = await callTool(co.token, "create_purchase_order", { supplier: co.supplier, lines: [{ sku: "TB-300", quantity: 2 }] });
    const r = await callTool(co.token, "confirm_delivery", { po_number: created.structuredContent.poNumber });
    expect(text(r)).toMatch(/hasn't been sent to the supplier yet/);
    expect(await onHand(co.orgId, "TB-300")).toBe(0);
  });
});

describe("cancelling (cancel_purchase_order)", () => {
  it("staff refused; a manager confirms; a received order can't be cancelled", async () => {
    const co = await makeCompany(freshOrgId("cancel"));
    const staff = await addStaff(co.orgId);
    expect(text(await callConfirmed(staff.token, "cancel_purchase_order", { po_number: "PO-1001", reason: "not needed" }))).toMatch(/^Forbidden \(403\)/);
    const done = await callConfirmed(co.token, "cancel_purchase_order", { po_number: "PO-1001", reason: "supplier out of stock" });
    expect(done.structuredContent).toEqual({ poNumber: "PO-1001", cancelled: true });
    expect(text(done)).toMatch(/already sent: tell the supplier/);
    const again = await callConfirmed(co.token, "cancel_purchase_order", { po_number: "PO-1001", reason: "again" });
    expect(text(again)).toMatch(/is cancelled, so it can't be cancelled/);
    // Nothing on order any more.
    expect(bySku((await callTool(co.token, "list_stock")).structuredContent.items)["TP-100"].onOrder).toBe(0);
  });
});

describe("the KPI dashboard (show_inventory_dashboard)", () => {
  it("adds up stock value, alerts, open orders and this month's sales", async () => {
    const co = await makeCompany(freshOrgId("kpi"));
    await callTool(co.token, "record_stock_movement", { sku: "TP-100", kind: "sale", quantity: 2 });
    const r = await callTool(co.token, "show_inventory_dashboard");
    expect(r.structuredContent).toMatchObject({
      currency: "PKR",
      products: 3,
      // 18 × 100 + 1 × 1000 at cost; 18 × 150 + 1 × 1300 at sale prices.
      stockValue: 2800,
      retailValue: 4000,
      lowStock: 1,
      outOfStock: 1,
      openOrders: 1,
      awaitingApproval: 0,
      overdueDeliveries: 0,
      openOrderValue: 1000,
      salesThisMonth: 300,
      grossMarginThisMonth: 100,
      receivedThisMonth: 0,
      valueByCategory: [{ label: "Panels", value: 2800 }],
    });
    // Both one under their reorder point; ties keep the table's order (by name).
    expect(r.structuredContent.needsAttention.map((i: any) => i.sku)).toEqual(["TB-300", "TI-200"]);
  });

  it("counts an overdue delivery", async () => {
    const co = await makeCompany(freshOrgId("kpi-late"));
    await asOwner((db) => db.query("UPDATE purchase_orders SET expected_on = current_date - 2 WHERE org_id = $1 AND po_number = 'PO-1001'", [co.orgId]));
    const r = await callTool(co.token, "show_inventory_dashboard");
    expect(r.structuredContent.overdueDeliveries).toBe(1);
    expect((await callTool(co.token, "list_purchase_orders")).structuredContent.orders[0].overdue).toBe(true);
  });
});

describe("tool annotations and screens", () => {
  it("marks read tools read-only, destructive tools destructive, and links the four screens", async () => {
    const co = await makeCompany(freshOrgId("annotations"));
    const { tools } = await callMcp(co.token, "tools/list");
    const tool = Object.fromEntries(tools.map((t: any) => [t.name, t]));
    for (const name of ["list_stock", "get_product", "list_suppliers", "open_reorder_form", "list_purchase_orders", "get_purchase_order", "show_inventory_dashboard"]) {
      expect(tool[name].annotations.readOnlyHint, name).toBe(true);
    }
    for (const name of ["record_stock_count", "decide_purchase_order", "cancel_purchase_order"]) {
      expect(tool[name].annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    for (const name of ["record_stock_movement", "create_purchase_order", "confirm_delivery", "save_supplier", "set_reorder_level"]) {
      expect(tool[name].annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
    const screens = Object.fromEntries(
      Object.entries(tool)
        .filter(([, t]: any) => t._meta?.ui?.resourceUri)
        .map(([n, t]: any) => [n, t._meta.ui.resourceUri]),
    );
    expect(screens).toEqual({
      list_stock: "ui://stockroom-inventory/stock-table.html",
      open_reorder_form: "ui://stockroom-inventory/reorder-form.html",
      create_purchase_order: "ui://stockroom-inventory/po-card.html",
      get_purchase_order: "ui://stockroom-inventory/po-card.html",
      show_inventory_dashboard: "ui://stockroom-inventory/dashboard.html",
    });
    // Every screen is served as a self-contained MCP Apps resource.
    for (const uri of new Set(Object.values(screens))) {
      const { contents } = await callMcp(co.token, "resources/read", { uri });
      expect(contents[0].mimeType).toBe("text/html;profile=mcp-app");
      expect(contents[0].text.length).toBeGreaterThan(1000);
    }
  });
});
