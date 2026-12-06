import { beforeAll, describe, expect, it } from "vitest";
import { callTool, joinDemoCompany, signUp, tokenFor } from "./helpers";
import { freshOrgId, makeCompany } from "./tenants";

// The step 6 tools. Paging runs on the demo company (read-only); orders are
// created in a small company of the test's own, so other tests' numbers
// never move.

let demoToken: string;
let shop: Awaited<ReturnType<typeof makeCompany>>;

beforeAll(async () => {
  demoToken = await tokenFor(await joinDemoCompany((await signUp("Hina")).userId, "member"));
  shop = await makeCompany(freshOrgId("orders"));
});

describe("list_orders", () => {
  it("pages through every demo order exactly once, newest first", async () => {
    const seen: any[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = (await callTool(demoToken, "list_orders", { limit: 50, ...(cursor ? { cursor } : {}) })).structuredContent;
      seen.push(...page.orders);
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(4); // 151 orders, 50 a page
    expect(seen).toHaveLength(151);
    expect(new Set(seen.map((o) => o.order_number)).size).toBe(151);
    const dates = seen.map((o) => o.order_date);
    expect([...dates].sort().reverse()).toEqual(dates);
    expect(seen[0]).not.toHaveProperty("order_id");
  });

  it("filters by dates, customer and product, and pages within the filter", async () => {
    const page1 = (await callTool(demoToken, "list_orders", { customer: "karachi", product: "Basmati", limit: 2 })).structuredContent;
    expect(page1.orders).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = (await callTool(demoToken, "list_orders", { customer: "karachi", product: "Basmati", limit: 2, cursor: page1.nextCursor }))
      .structuredContent;
    for (const o of [...page1.orders, ...page2.orders]) expect(o.customer).toBe("Karachi Foods");
    expect(page2.orders[0].order_number).not.toBe(page1.orders[1].order_number);

    const november = (await callTool(demoToken, "list_orders", { from: "2026-11-01", to: "2026-11-30", limit: 50 })).structuredContent;
    expect(november.orders.length).toBeGreaterThan(0);
    for (const o of november.orders) expect(o.order_date.startsWith("2026-11")).toBe(true);
  });

  it("treats % and _ in a search as plain text, and rejects a forged cursor or backwards dates", async () => {
    expect((await callTool(demoToken, "list_orders", { customer: "%" })).structuredContent.orders).toEqual([]);
    const forged = await callTool(demoToken, "list_orders", { cursor: "not-a-cursor" });
    expect(forged.isError).toBe(true);
    expect(forged.content[0].text).toContain("without a cursor");
    expect((await callTool(demoToken, "list_orders", { from: "2026-11-30", to: "2026-11-01" })).isError).toBe(true);
  });
});

describe("get_sales_summary", () => {
  it("totals by month, product and customer, which all add up to the same grand total", async () => {
    const results = await Promise.all(
      ["month", "product", "customer"].map(async (group_by) =>
        (await callTool(demoToken, "get_sales_summary", { group_by, limit: 50 })).structuredContent,
      ),
    );
    const [months, products, customers] = results;
    expect(months.rows).toHaveLength(12);
    for (const r of results) {
      const sum = r.rows.reduce((t: number, row: any) => t + row.revenue, 0);
      expect(sum).toBeCloseTo(months.totals.revenue, 2);
    }
    expect(products.rows[0].revenue).toBeGreaterThanOrEqual(products.rows[1].revenue);
    expect(customers.groupsInTotal).toBe(11);
  });

  it("shows only the top N, and says how many there are", async () => {
    const top3 = await callTool(demoToken, "get_sales_summary", { group_by: "product", limit: 3 });
    expect(top3.structuredContent.rows).toHaveLength(3);
    expect(top3.content[0].text).toContain("Top 3 of");
  });
});

describe("create_order", () => {
  it("creates the order and its lines together, at today's catalog prices", async () => {
    const result = await callTool(shop.token, "create_order", {
      customer_email: shop.customerEmail.toUpperCase(),
      order_date: "2026-12-01",
      items: [
        { product: "rice 1KG", quantity: 4 },
        { product: "Salt 800g", quantity: 10 },
      ],
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      orderNumber: "SO-1003",
      orderDate: "2026-12-01",
      customer: "Test Shop",
      total: 2100,
    });
    expect(result.structuredContent.items).toEqual(
      expect.arrayContaining([
        { product: "Rice 1kg", quantity: 4, unitPrice: 300, lineTotal: 1200 },
        { product: "Salt 800g", quantity: 10, unitPrice: 90, lineTotal: 900 },
      ]),
    );
    const listed = (await callTool(shop.token, "list_orders", { limit: 1 })).structuredContent.orders[0];
    expect(listed).toMatchObject({ order_number: "SO-1003", lines: 2, units: 14, total: 2100 });
  });

  it("refuses a repeated product, an unknown product and a bad quantity, and saves nothing", async () => {
    const before = (await callTool(shop.token, "get_sales_summary", { group_by: "month" })).structuredContent.totals.orders;
    const twice = await callTool(shop.token, "create_order", {
      customer_email: shop.customerEmail,
      items: [{ product: "Tea 100g", quantity: 1 }, { product: "tea 100g", quantity: 2 }],
    });
    expect(twice.isError).toBe(true);
    expect(twice.content[0].text).toContain("listed twice");

    const unknown = await callTool(shop.token, "create_order", {
      customer_email: shop.customerEmail,
      items: [{ product: "Tea 100g", quantity: 1 }, { product: "Coffee", quantity: 1 }],
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toContain("Unknown product(s): Coffee");

    const zero = await callTool(shop.token, "create_order", {
      customer_email: shop.customerEmail,
      items: [{ product: "Tea 100g", quantity: 0 }],
    }).catch((error: Error) => ({ isError: true, thrown: error.message }));
    expect(zero.isError).toBe(true);

    const after = (await callTool(shop.token, "get_sales_summary", { group_by: "month" })).structuredContent.totals.orders;
    expect(after).toBe(before);
  });

  it("gives two orders created at the same moment different numbers", async () => {
    const order = () =>
      callTool(shop.token, "create_order", { customer_email: shop.customerEmail, items: [{ product: "Tea 100g", quantity: 1 }] });
    const [first, second] = await Promise.all([order(), order()]);
    const numbers = [first.structuredContent.orderNumber, second.structuredContent.orderNumber].sort();
    expect(numbers[0]).not.toBe(numbers[1]);
  });
});
