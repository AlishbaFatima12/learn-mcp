import { beforeAll, describe, expect, it } from "vitest";
import { monthsIn, previousPeriod } from "../src/dashboard";
import { addMember, callTool, signUp, tokenFor } from "./helpers";
import { asOwner, freshOrgId, makeCompany } from "./tenants";

// Step 19: the intent-driven dashboard. One small company of the test's own
// (test/tenants.ts makeCompany): SO-1001 on 2026-10-05 (Rice 1kg × 2 at 300,
// Tea 100g × 1 at 450 = 1050), SO-1002 on 2026-11-10 (Tea 100g × 3 = 1350),
// a monthly revenue target of 3000 in its playbook, and a published 2025 report.

let shop: Awaited<ReturnType<typeof makeCompany>>;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

beforeAll(async () => {
  shop = await makeCompany(freshOrgId("dashboard"));
});

describe("periods", () => {
  it("compares with the period of the same length just before", () => {
    expect(previousPeriod({ from: "2026-11-01", to: "2026-11-30" })).toEqual({ from: "2026-10-02", to: "2026-10-31" });
    expect(previousPeriod({ from: "2026-07-01", to: "2026-09-30" })).toEqual({ from: "2026-03-31", to: "2026-06-30" });
    expect(monthsIn({ from: "2026-07-01", to: "2026-09-30" })).toBe(3);
    expect(monthsIn({ from: "2026-12-15", to: "2027-01-10" })).toBe(2);
  });
});

describe("get_sales_kpis (the KPI card)", () => {
  it("gives the period's numbers against the period before, the playbook target and the top names", async () => {
    const result = await callTool(shop.token, "get_sales_kpis", { from: "2026-11-01", to: "2026-11-30" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      currency: "PKR",
      previous: { from: "2026-10-02", to: "2026-10-31" },
      revenue: 1350,
      orders: 1,
      units: 3,
      averageOrder: 1350,
      previousRevenue: 1050,
      revenueChangePct: 28.6,
      ordersChangePct: 0,
      target: 3000,
      targetPct: 45,
      projectedRevenue: null,
      topProduct: "Tea 100g",
      topCustomer: "Test Shop",
    });
    expect(result.content[0].text).toContain("+28.6%");
  });

  it("projects a period that is still running, and says when there is nothing to compare", async () => {
    const now = Date.now();
    const running = (await callTool(shop.token, "get_sales_kpis", { from: iso(now - 86_400_000), to: iso(now + 28 * 86_400_000) })).structuredContent;
    expect(running.revenue).toBe(0);
    expect(running.projectedRevenue).toBe(0);
    // SO-1001 is the company's first order: October has nothing before it to compare with.
    const first = (await callTool(shop.token, "get_sales_kpis", { from: "2026-10-01", to: "2026-10-31" })).structuredContent;
    expect(first).toMatchObject({ revenue: 1050, previousRevenue: 0, revenueChangePct: null, projectedRevenue: null });
  });

  it("refuses backwards dates, and has no company or user argument", async () => {
    expect((await callTool(shop.token, "get_sales_kpis", { from: "2026-11-30", to: "2026-11-01" })).isError).toBe(true);
    expect((await callTool(shop.token, "get_sales_kpis", { from: "2026-11-01" })).isError).toBe(true);
  });
});

describe("show_sales_dashboard (panels the model picks)", () => {
  it("fills only the panels asked for, in that order, from the company's own data", async () => {
    const result = await callTool(shop.token, "show_sales_dashboard", {
      panels: ["kpis", "top_products", "recent_orders", "reports"],
      from: "2026-10-01",
      to: "2026-11-30",
      title: "Q4 so far",
    });
    expect(result.isError).toBeFalsy();
    const s = result.structuredContent;
    expect(s.panels).toEqual(["kpis", "top_products", "recent_orders", "reports"]);
    expect(Object.keys(s.data).sort()).toEqual(["kpis", "recent_orders", "reports", "top_products"]);
    expect(s.title).toBe("Q4 so far");
    expect(s.data.kpis).toMatchObject({ revenue: 2400, orders: 2, target: 6000, targetPct: 40 });
    expect(s.data.top_products.rows.map((r: any) => [r.product, r.revenue])).toEqual([["Tea 100g", 1800], ["Rice 1kg", 600]]);
    expect(s.data.recent_orders.map((o: any) => o.order_number)).toEqual(["SO-1002", "SO-1001"]);
    expect(s.data.reports).toEqual([expect.objectContaining({ reportId: shop.reportId, year: 2025, status: "published", revenue: null })]);
  });

  it("covers all history without a period, and keeps every list panel to 5 rows", async () => {
    const s = (await callTool(shop.token, "show_sales_dashboard", { panels: ["trend", "top_customers"] })).structuredContent;
    expect(s.data.trend.rows.map((r: any) => [r.month, r.revenue])).toEqual([["2026-10", 1050], ["2026-11", 1350]]);
    expect(s.data.top_customers.rows).toHaveLength(1);
  });

  it("reads the draft from the caller's own Durable Object: a colleague sees none", async () => {
    const added = await callTool(shop.token, "add_to_draft", { customer_email: shop.customerEmail, items: [{ product: "Salt 800g", quantity: 4 }] });
    expect(added.isError, JSON.stringify(added.content)).toBeFalsy();
    const board = await callTool(shop.token, "show_sales_dashboard", { panels: ["draft", "imports"] });
    expect(board.isError, JSON.stringify(board.content)).toBeFalsy();
    const mine = board.structuredContent.data;
    expect(mine.draft).toEqual({ customerEmail: shop.customerEmail, orderDate: null, items: [{ product: "Salt 800g", quantity: 4 }] });
    // The seeded import was started by "seed", not this admin: the imports panel lists only the caller's own.
    expect(mine.imports).toEqual([]);

    const colleague = await signUp("Colleague");
    await addMember(shop.orgId, colleague.userId, "member");
    const theirs = await callTool(await tokenFor({ userId: colleague.userId, orgId: shop.orgId }), "show_sales_dashboard", { panels: ["draft"] });
    expect(theirs.isError, JSON.stringify(theirs.content)).toBeFalsy();
    expect(theirs.structuredContent.data.draft).toBeNull();
  });

  it("the imports panel counts the caller's own import: done, not imported and still pending", async () => {
    const importId = crypto.randomUUID();
    await asOwner(async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [shop.orgId]);
      await db.query("INSERT INTO imports (org_id, import_id, started_by, total_rows, batch_count) VALUES ($1, $2, $3, 4, 1)", [shop.orgId, importId, shop.adminUserId]);
      await db.query("INSERT INTO import_rows (org_id, import_id, line, outcome) VALUES ($1, $2, 2, 'done'), ($1, $2, 3, 'failed')", [shop.orgId, importId]);
      await db.query("COMMIT");
    });
    const imports = (await callTool(shop.token, "show_sales_dashboard", { panels: ["imports"] })).structuredContent.data.imports;
    expect(imports).toEqual([expect.objectContaining({ importId, status: "running", totalRows: 4, rowsDone: 1, rowsNotImported: 1, rowsPending: 2 })]);
  });

  it("accepts only panels from the fixed list, each once, 1 to 6 of them", async () => {
    for (const panels of [[], ["kpis", "kpis"], ["html"], ["kpis", "trend", "top_products", "top_customers", "recent_orders", "draft", "imports"]]) {
      expect((await callTool(shop.token, "show_sales_dashboard", { panels })).isError, JSON.stringify(panels)).toBe(true);
    }
    expect((await callTool(shop.token, "show_sales_dashboard", { panels: ["trend"], from: "2026-12-01", to: "2026-01-01" })).isError).toBe(true);
  });
});
